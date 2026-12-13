<?php
if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Watches the WooCommerce cart and keeps a snapshot row up to date in the
 * cartrenew_carts table. Marks the cart "recovered" the moment an order is
 * placed, so the cron sweep never sends a message for a completed purchase.
 *
 * When the order is for a cart CartRenew already has (a reminder went out or
 * was queued), the order remembers that cart, and once the order is paid the
 * plugin tells CartRenew, so the sale shows as recovered on the dashboard.
 */
class CartRenew_WC_Tracker {

	const META_CART_KEY = '_cartrenew_cart_key';
	const META_REPORTED = '_cartrenew_reported';

	public static function init() {
		add_action( 'woocommerce_cart_updated', array( __CLASS__, 'save_snapshot' ) );
		add_action( 'woocommerce_add_to_cart', array( __CLASS__, 'save_snapshot' ) );
		add_action( 'woocommerce_after_cart_item_quantity_update', array( __CLASS__, 'save_snapshot' ) );
		add_action( 'woocommerce_cart_item_removed', array( __CLASS__, 'save_snapshot' ) );

		// Order placed → this cart is recovered, stop any pending send.
		add_action( 'woocommerce_checkout_order_processed', array( __CLASS__, 'mark_recovered' ), 10, 1 );
		add_action( 'woocommerce_store_api_checkout_order_processed', array( __CLASS__, 'mark_recovered' ), 10, 1 );
		add_action( 'woocommerce_thankyou', array( __CLASS__, 'mark_recovered' ), 10, 1 );

		// Paid → report the sale to CartRenew (once per order).
		add_action( 'woocommerce_payment_complete', array( __CLASS__, 'maybe_report_paid_order' ), 10, 1 );
		add_action( 'woocommerce_order_status_processing', array( __CLASS__, 'maybe_report_paid_order' ), 10, 1 );
		add_action( 'woocommerce_order_status_completed', array( __CLASS__, 'maybe_report_paid_order' ), 10, 1 );
	}

	/**
	 * Stable identifier for the current shopper's cart, guest or logged-in.
	 */
	private static function get_cart_key() {
		if ( ! WC()->session ) {
			return null;
		}

		if ( is_user_logged_in() ) {
			return 'user_' . get_current_user_id();
		}

		$customer_id = WC()->session->get_customer_id();
		return 'session_' . $customer_id;
	}

	public static function save_snapshot() {
		$settings = CartRenew_WC_Settings::get_settings();
		if ( empty( $settings['enabled'] ) ) {
			return;
		}

		if ( ! WC()->cart || WC()->cart->is_empty() ) {
			return;
		}

		$cart_key = self::get_cart_key();
		if ( ! $cart_key ) {
			return;
		}

		$items = array();
		foreach ( WC()->cart->get_cart() as $item ) {
			$product = $item['data'];
			if ( ! $product ) {
				continue;
			}
			$items[] = array(
				'name'         => $product->get_name(),
				'quantity'     => $item['quantity'],
				'price'        => $product->get_price(),
				// Needed to rebuild the cart from the WhatsApp restore link.
				'product_id'   => isset( $item['product_id'] ) ? absint( $item['product_id'] ) : 0,
				'variation_id' => isset( $item['variation_id'] ) ? absint( $item['variation_id'] ) : 0,
				'variation'    => ( isset( $item['variation'] ) && is_array( $item['variation'] ) ) ? $item['variation'] : array(),
			);
		}

		$phone   = WC()->session->get( 'cartrenew_phone', '' );
		$consent = WC()->session->get( 'cartrenew_consent', '' );

		// Prefer the first name typed at checkout; fall back to the account name.
		$customer_name = WC()->session->get( 'cartrenew_name', '' );
		if ( '' === $customer_name && is_user_logged_in() ) {
			$user          = wp_get_current_user();
			$customer_name = $user->display_name;
		}

		$consent_at   = WC()->session->get( 'cartrenew_consent_at', '' );
		$consent_text = WC()->session->get( 'cartrenew_consent_text', '' );

		$data = array(
			'customer_name' => $customer_name,
			'phone_number'  => $phone ? $phone : null,
			'consent'       => ( 'yes' === $consent ) ? 1 : 0,
			// Record of the opt-in: when (UTC) and the exact words the shopper ticked.
			'consent_at'    => ( 'yes' === $consent && $consent_at ) ? $consent_at : null,
			'consent_text'  => ( 'yes' === $consent && $consent_text ) ? mb_substr( $consent_text, 0, 255 ) : null,
			'cart_contents' => wp_json_encode( $items ),
			'cart_total'    => WC()->cart->get_total( 'edit' ),
			'checkout_url'  => wc_get_cart_url(),
		);

		CartRenew_WC_DB::upsert_cart( $cart_key, $data );
	}

	public static function mark_recovered( $order ) {
		$order_id = is_a( $order, 'WC_Order' ) ? $order->get_id() : absint( $order );
		if ( ! $order_id ) {
			return;
		}

		$cart_key     = self::get_cart_key();
		$restored_key = WC()->session ? WC()->session->get( 'cartrenew_restored_key', '' ) : '';

		// The cart CartRenew already has: the one the shopper came back to via the
		// WhatsApp restore link first, otherwise their own cart. Read it before the
		// rows are marked recovered below.
		$sent_key = '';
		foreach ( array( $restored_key, $cart_key ) as $key ) {
			if ( ! $key ) {
				continue;
			}
			$row = CartRenew_WC_DB::get_cart( $key );
			if ( $row && 'sent' === $row->status ) {
				$sent_key = $key;
				break;
			}
		}

		if ( $cart_key ) {
			CartRenew_WC_DB::mark_status( $cart_key, 'recovered', array( 'order_id' => $order_id ) );
		}

		// The shopper came back through a WhatsApp restore link: the original cart
		// (the one the reminder was sent for) is the one that was recovered.
		if ( $restored_key && $restored_key !== $cart_key ) {
			CartRenew_WC_DB::mark_status( $restored_key, 'recovered', array( 'order_id' => $order_id ) );
		}

		$order = wc_get_order( $order_id );
		if ( ! $order ) {
			return;
		}

		if ( $sent_key && ! $order->get_meta( self::META_CART_KEY ) ) {
			$order->update_meta_data( self::META_CART_KEY, $sent_key );
			$order->save();
		}

		if ( $order->is_paid() ) {
			self::maybe_report_paid_order( $order_id );
		}
	}

	/**
	 * Queues the "this cart turned into a paid order" report, once per order.
	 * Runs in the background so a slow CartRenew API never delays checkout.
	 */
	public static function maybe_report_paid_order( $order_id ) {
		$order = wc_get_order( $order_id );
		if ( ! $order || ! $order->is_paid() ) {
			return;
		}
		if ( ! $order->get_meta( self::META_CART_KEY ) || $order->get_meta( self::META_REPORTED ) ) {
			return;
		}

		$order->update_meta_data( self::META_REPORTED, gmdate( 'Y-m-d H:i:s' ) );
		$order->save();

		CartRenew_WC_Cron::queue_order_report( $order->get_id(), 1 );
	}
}
