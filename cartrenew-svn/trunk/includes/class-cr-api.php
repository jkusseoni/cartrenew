<?php
if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Sends an abandoned-cart payload to the CartRenew backend.
 *
 * Posts to {api_base}/abandoned-cart (app/api/woocommerce/abandoned-cart in the
 * CartRenew backend). The backend verifies store_id + api_key (Bearer token),
 * de-duplicates per cart_key, normalises the phone to E.164 and sends the
 * WhatsApp recovery template.
 */
class CartRenew_WC_API {

	public static function send_abandoned_cart( $cart_row ) {
		$settings = CartRenew_WC_Settings::get_settings();

		if ( empty( $settings['store_id'] ) || empty( $settings['api_key'] ) ) {
			return new WP_Error( 'cartrenew_not_configured', 'CartRenew store_id / api_key not set.' );
		}

		$endpoint = CartRenew_WC_Settings::api_base() . 'abandoned-cart';

		// Send only what the message needs (no product ids / variation data).
		$items = array();
		$saved = json_decode( (string) $cart_row->cart_contents, true );
		foreach ( is_array( $saved ) ? $saved : array() as $item ) {
			$items[] = array(
				'name'     => isset( $item['name'] ) ? $item['name'] : '',
				'quantity' => isset( $item['quantity'] ) ? $item['quantity'] : 1,
				'price'    => isset( $item['price'] ) ? $item['price'] : 0,
			);
		}

		// Link that rebuilds the cart wherever it is opened.
		$token = CartRenew_WC_DB::ensure_token( $cart_row );

		$body = array(
			'store_id'      => $settings['store_id'],
			'cart_key'      => $cart_row->cart_key,
			'customer_name' => $cart_row->customer_name,
			'phone_number'  => $cart_row->phone_number,
			'cart_total'    => $cart_row->cart_total,
			'checkout_url'  => CartRenew_WC_Restore::url_for( $token ),
			'cart_contents' => $items,
			'site_url'      => home_url(),
		);

		$response = wp_remote_post(
			$endpoint,
			array(
				'timeout' => 15,
				'headers' => array(
					'Content-Type'  => 'application/json',
					'Authorization' => 'Bearer ' . $settings['api_key'],
				),
				'body'    => wp_json_encode( $body ),
			)
		);

		if ( is_wp_error( $response ) ) {
			return $response;
		}

		$code = wp_remote_retrieve_response_code( $response );

		// Free message limit reached: not a failure of this cart, the account
		// needs a paid plan before more messages can be sent.
		if ( 402 === (int) $code ) {
			return new WP_Error( 'cartrenew_trial_limit', 'CartRenew free message limit reached.' );
		}

		if ( $code < 200 || $code >= 300 ) {
			return new WP_Error(
				'cartrenew_api_error',
				sprintf( 'CartRenew API returned HTTP %d', $code ),
				array(
					'status' => (int) $code,
					'body'   => wp_remote_retrieve_body( $response ),
				)
			);
		}

		return true;
	}

	/**
	 * True when a failed request is worth trying again: no HTTP answer at all
	 * (timeout, DNS, connection) or a server error. A 4xx means CartRenew
	 * refused this cart, and resending it would get the same answer.
	 */
	public static function is_retryable( $error ) {
		if ( ! is_wp_error( $error ) ) {
			return false;
		}
		$data   = $error->get_error_data();
		$status = is_array( $data ) && isset( $data['status'] ) ? (int) $data['status'] : 0;
		return 0 === $status || $status >= 500;
	}

	/**
	 * Tells CartRenew that a cart it sent a reminder for turned into a paid
	 * order, so the cart is closed and the sale shows on the merchant's
	 * dashboard. Sends the store ID, the cart key CartRenew already has, the
	 * order number, total and currency. No customer details.
	 */
	public static function report_order( $cart_key, $order ) {
		$settings = CartRenew_WC_Settings::get_settings();

		if ( empty( $settings['store_id'] ) || empty( $settings['api_key'] ) ) {
			return new WP_Error( 'cartrenew_not_configured', 'CartRenew store_id / api_key not set.' );
		}

		$response = wp_remote_post(
			CartRenew_WC_Settings::api_base() . 'order-completed',
			array(
				'timeout' => 15,
				'headers' => array(
					'Content-Type'  => 'application/json',
					'Authorization' => 'Bearer ' . $settings['api_key'],
				),
				'body'    => wp_json_encode(
					array(
						'store_id'    => $settings['store_id'],
						'cart_key'    => $cart_key,
						'order_id'    => $order->get_id(),
						'order_total' => (float) $order->get_total(),
						'currency'    => $order->get_currency(),
					)
				),
			)
		);

		if ( is_wp_error( $response ) ) {
			return $response;
		}

		$code = (int) wp_remote_retrieve_response_code( $response );
		if ( $code < 200 || $code >= 300 ) {
			return new WP_Error(
				'cartrenew_api_error',
				sprintf( 'CartRenew API returned HTTP %d', $code ),
				array( 'status' => $code )
			);
		}

		return true;
	}
}
