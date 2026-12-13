<?php
if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Hooks CartRenew into WordPress's privacy tools (Tools → Export / Erase
 * Personal Data), and adds a suggested paragraph to the store's privacy
 * policy guide.
 *
 * A shopper's cart rows are found by email address: their account (logged-in
 * carts are keyed user_<id>), the phone numbers on their orders, and the cart
 * key saved on any order CartRenew reported.
 */
class CartRenew_WC_Privacy {

	const ID = 'cartrenew-for-woocommerce';

	public static function init() {
		add_filter( 'wp_privacy_personal_data_exporters', array( __CLASS__, 'register_exporter' ) );
		add_filter( 'wp_privacy_personal_data_erasers', array( __CLASS__, 'register_eraser' ) );
		add_action( 'admin_init', array( __CLASS__, 'add_policy_content' ) );
	}

	public static function register_exporter( $exporters ) {
		$exporters[ self::ID ] = array(
			'exporter_friendly_name' => __( 'CartRenew abandoned carts', 'cartrenew-for-woocommerce' ),
			'callback'               => array( __CLASS__, 'export' ),
		);
		return $exporters;
	}

	public static function register_eraser( $erasers ) {
		$erasers[ self::ID ] = array(
			'eraser_friendly_name' => __( 'CartRenew abandoned carts', 'cartrenew-for-woocommerce' ),
			'callback'             => array( __CLASS__, 'erase' ),
		);
		return $erasers;
	}

	/**
	 * Cart rows that belong to the person with this email address.
	 */
	private static function rows_for_email( $email ) {
		$email = sanitize_email( $email );
		if ( ! $email ) {
			return array();
		}

		$cart_keys = array();
		$phones    = array();

		$user = get_user_by( 'email', $email );
		if ( $user ) {
			$cart_keys[] = 'user_' . $user->ID;
			$phones[]    = get_user_meta( $user->ID, 'billing_phone', true );
		}

		if ( function_exists( 'wc_get_orders' ) ) {
			$orders = wc_get_orders(
				array(
					'billing_email' => $email,
					'limit'         => 200,
					'return'        => 'objects',
				)
			);
			foreach ( $orders as $order ) {
				$phones[] = $order->get_billing_phone();
				$key      = $order->get_meta( CartRenew_WC_Tracker::META_CART_KEY );
				if ( $key ) {
					$cart_keys[] = $key;
				}
			}
		}

		return CartRenew_WC_DB::find_for_person( $cart_keys, $phones );
	}

	public static function export( $email, $page = 1 ) {
		$items = array();

		foreach ( self::rows_for_email( $email ) as $row ) {
			$data = array(
				array(
					'name'  => __( 'Name', 'cartrenew-for-woocommerce' ),
					'value' => (string) $row->customer_name,
				),
				array(
					'name'  => __( 'WhatsApp number', 'cartrenew-for-woocommerce' ),
					'value' => (string) $row->phone_number,
				),
				array(
					'name'  => __( 'Agreed to WhatsApp reminders', 'cartrenew-for-woocommerce' ),
					'value' => $row->consent ? __( 'Yes', 'cartrenew-for-woocommerce' ) : __( 'No', 'cartrenew-for-woocommerce' ),
				),
				array(
					'name'  => __( 'Agreed at (UTC)', 'cartrenew-for-woocommerce' ),
					'value' => isset( $row->consent_at ) ? (string) $row->consent_at : '',
				),
				array(
					'name'  => __( 'Wording agreed to', 'cartrenew-for-woocommerce' ),
					'value' => isset( $row->consent_text ) ? (string) $row->consent_text : '',
				),
				array(
					'name'  => __( 'Cart contents', 'cartrenew-for-woocommerce' ),
					'value' => (string) $row->cart_contents,
				),
				array(
					'name'  => __( 'Cart total', 'cartrenew-for-woocommerce' ),
					'value' => (string) $row->cart_total,
				),
				array(
					'name'  => __( 'Status', 'cartrenew-for-woocommerce' ),
					'value' => (string) $row->status,
				),
				array(
					'name'  => __( 'Last activity', 'cartrenew-for-woocommerce' ),
					'value' => (string) $row->last_activity,
				),
			);

			$items[] = array(
				'group_id'    => 'cartrenew-carts',
				'group_label' => __( 'CartRenew abandoned carts', 'cartrenew-for-woocommerce' ),
				'item_id'     => 'cartrenew-cart-' . absint( $row->id ),
				'data'        => $data,
			);
		}

		return array(
			'data' => $items,
			'done' => true,
		);
	}

	public static function erase( $email, $page = 1 ) {
		$ids = array();
		foreach ( self::rows_for_email( $email ) as $row ) {
			$ids[] = $row->id;
		}

		$removed = CartRenew_WC_DB::delete_rows( $ids );

		return array(
			'items_removed'  => $removed > 0,
			'items_retained' => false,
			'messages'       => array(),
			'done'           => true,
		);
	}

	public static function add_policy_content() {
		if ( ! function_exists( 'wp_add_privacy_policy_content' ) ) {
			return;
		}

		$content  = '<p>' . esc_html__( 'If you tick the WhatsApp reminder box in your cart or at checkout, we save your name, WhatsApp number, the items in your cart and when you agreed. If you leave without ordering, we send this to CartRenew (cartrenew.com), which sends you one reminder on WhatsApp with a link back to your cart.', 'cartrenew-for-woocommerce' ) . '</p>';
		$content .= '<p>' . esc_html__( 'If you then order from a reminder, we tell CartRenew the order number, total and currency so the store can see the sale. No other customer details are sent with it.', 'cartrenew-for-woocommerce' ) . '</p>';
		$content .= '<p>' . esc_html__( 'Saved carts are deleted from this site after 30 days. You can ask us to export or erase this data at any time.', 'cartrenew-for-woocommerce' ) . '</p>';

		wp_add_privacy_policy_content( __( 'CartRenew for WooCommerce', 'cartrenew-for-woocommerce' ), wp_kses_post( $content ) );
	}
}
