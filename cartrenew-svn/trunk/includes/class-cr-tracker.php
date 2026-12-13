<?php
if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Watches the WooCommerce cart and keeps a snapshot row up to date in the
 * cartrenew_carts table. Marks the cart "recovered" the moment an order is
 * placed, so the cron sweep never sends a message for a completed purchase.
 */
class CartRenew_WC_Tracker {

	public static function init() {
		add_action( 'woocommerce_cart_updated', array( __CLASS__, 'save_snapshot' ) );
		add_action( 'woocommerce_add_to_cart', array( __CLASS__, 'save_snapshot' ) );
		add_action( 'woocommerce_after_cart_item_quantity_update', array( __CLASS__, 'save_snapshot' ) );
		add_action( 'woocommerce_cart_item_removed', array( __CLASS__, 'save_snapshot' ) );

		// Order placed → this cart is recovered, stop any pending send.
		add_action( 'woocommerce_checkout_order_processed', array( __CLASS__, 'mark_recovered' ), 10, 1 );
		add_action( 'woocommerce_store_api_checkout_order_processed', array( __CLASS__, 'mark_recovered' ), 10, 1 );
		add_action( 'woocommerce_thankyou', array( __CLASS__, 'mark_recovered' ), 10, 1 );

		// Order paid → tell CartRenew, if CartRenew had this cart.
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
				'name'     => $product->get_name(),
				'quantity' => $item['quantity'],
				'price'    => $product->get_price(),
			);
		}

		$phone   = WC()->session->get( 'cartrenew_phone', '' );
		$consent = WC()->session->get( 'cartrenew_consent', '' );

		$customer_name = '';
		if ( is_user_logged_in() ) {
			$user          = wp_get_current_user();
			$customer_name = $user->display_name;
		}

		$data = array(
			'customer_name' => $customer_name,
			'phone_number'  => $phone ? $phone : null,
			'consent'       => ( 'yes' === $consent ) ? 1 : 0,
			'cart_contents' => wp_json_encode( $items ),
			'cart_total'    => WC()->cart->get_total( 'edit' ),
			'checkout_url'  => wc_get_cart_url(),
		);

		CartRenew_WC_DB::upsert_cart( $cart_key, $data );
	}

	/**
	 * Order meta keys. The cart key is stored on the order at checkout because
	 * the paid hooks often run later, from a payment gateway's callback, with no
	 * shopper session to read it from.
	 */
	const META_CART_KEY = '_cartrenew_cart_key';
	const META_REPORTED = '_cartrenew_reported';

	public static function mark_recovered( $order_id ) {
		$order = wc_get_order( $order_id );
		if ( ! $order ) {
			return;
		}

		$cart_key = self::get_cart_key();
		$row      = $cart_key ? CartRenew_WC_DB::get_cart( $cart_key ) : null;

		if ( ! $row || ! in_array( $row->status, array( 'sent', 'send_failed' ), true ) ) {
			// The shopper may have come back from WhatsApp on another device.
			$by_phone = CartRenew_WC_DB::find_handed_over_cart_by_phone( $order->get_billing_phone() );
			if ( $by_phone ) {
				$row = $by_phone;
			}
		}

		if ( $cart_key ) {
			CartRenew_WC_DB::mark_status( $cart_key, 'recovered', array( 'order_id' => $order->get_id() ) );
		}

		if ( ! $row || ! in_array( $row->status, array( 'sent', 'send_failed' ), true ) ) {
			return;
		}

		if ( $row->cart_key !== $cart_key ) {
			CartRenew_WC_DB::mark_status( $row->cart_key, 'recovered', array( 'order_id' => $order->get_id() ) );
		}

		if ( ! $order->get_meta( self::META_CART_KEY ) ) {
			$order->update_meta_data( self::META_CART_KEY, $row->cart_key );
			$order->save();
		}

		if ( $order->is_paid() ) {
			self::maybe_report_paid_order( $order->get_id() );
		}
	}

	/**
	 * Queues one report to CartRenew per paid order whose cart CartRenew had.
	 * Runs in the background so checkout and payment callbacks never wait on
	 * the CartRenew API.
	 */
	public static function maybe_report_paid_order( $order_id ) {
		$order = wc_get_order( $order_id );
		if ( ! $order || ! $order->is_paid() ) {
			return;
		}

		$cart_key = $order->get_meta( self::META_CART_KEY );
		if ( ! $cart_key || $order->get_meta( self::META_REPORTED ) ) {
			return;
		}

		$order->update_meta_data( self::META_REPORTED, current_time( 'mysql' ) );
		$order->save();

		CartRenew_WC_Cron::queue_order_report( $order->get_id(), 1 );
	}
}
