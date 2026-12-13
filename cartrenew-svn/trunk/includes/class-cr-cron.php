<?php
if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Runs every 5 minutes (registered in the main plugin file). Finds carts
 * that have gone quiet past the configured wait time, with phone + consent
 * present, and hands each one to CartRenew_WC_API. Rate-limited implicitly
 * by "status='tracking'" only matching once per cart (marked 'sent' or
 * 'send_failed' afterwards, never resent).
 */
class CartRenew_WC_Cron {

	const REPORT_HOOK         = 'cartrenew_wc_report_order';
	const REPORT_MAX_ATTEMPTS = 3;

	public static function init() {
		add_action( 'cartrenew_wc_check_abandoned', array( __CLASS__, 'run' ) );
		add_action( self::REPORT_HOOK, array( __CLASS__, 'report_order' ), 10, 2 );
	}

	/**
	 * Runs the order report in the background: Action Scheduler (bundled with
	 * WooCommerce) when present, otherwise a one-off WP-Cron event.
	 */
	public static function queue_order_report( $order_id, $attempt, $delay = 0 ) {
		$args = array( absint( $order_id ), absint( $attempt ) );

		if ( 0 === $delay && function_exists( 'as_enqueue_async_action' ) ) {
			as_enqueue_async_action( self::REPORT_HOOK, $args, 'cartrenew' );
			return;
		}
		if ( function_exists( 'as_schedule_single_action' ) ) {
			as_schedule_single_action( time() + $delay, self::REPORT_HOOK, $args, 'cartrenew' );
			return;
		}

		wp_schedule_single_event( time() + $delay, self::REPORT_HOOK, $args );
	}

	public static function report_order( $order_id, $attempt = 1 ) {
		$order = wc_get_order( $order_id );
		if ( ! $order ) {
			return;
		}

		$cart_key = $order->get_meta( CartRenew_WC_Tracker::META_CART_KEY );
		if ( ! $cart_key ) {
			return;
		}

		$result = CartRenew_WC_API::report_order( $cart_key, $order );
		if ( ! is_wp_error( $result ) ) {
			return;
		}

		$data   = $result->get_error_data();
		$status = is_array( $data ) && isset( $data['status'] ) ? (int) $data['status'] : 0;

		// Retry network errors and server errors, not a rejected request.
		$retryable = 0 === $status || $status >= 500;
		if ( $retryable && $attempt < self::REPORT_MAX_ATTEMPTS ) {
			self::queue_order_report( $order_id, $attempt + 1, 10 * MINUTE_IN_SECONDS * $attempt );
			return;
		}

		// phpcs:ignore WordPress.PHP.DevelopmentFunctions.error_log_error_log -- intentional debug trail.
		error_log( 'CartRenew WC order report failed for order ' . absint( $order_id ) . ': ' . $result->get_error_message() );
	}

	public static function run() {
		$settings = CartRenew_WC_Settings::get_settings();
		if ( empty( $settings['enabled'] ) ) {
			return;
		}

		$minutes = ! empty( $settings['abandon_minutes'] ) ? absint( $settings['abandon_minutes'] ) : 20;
		$carts   = CartRenew_WC_DB::get_abandoned_carts( $minutes );

		foreach ( $carts as $cart ) {
			$result = CartRenew_WC_API::send_abandoned_cart( $cart );

			if ( is_wp_error( $result ) ) {
				CartRenew_WC_DB::mark_status(
					$cart->cart_key,
					'send_failed',
					array( 'sent_at' => current_time( 'mysql' ) )
				);
				// phpcs:ignore WordPress.PHP.DevelopmentFunctions.error_log_error_log -- intentional debug trail during dev.
				error_log( 'CartRenew WC send failed for cart ' . $cart->cart_key . ': ' . $result->get_error_message() );
				continue;
			}

			CartRenew_WC_DB::mark_status(
				$cart->cart_key,
				'sent',
				array( 'sent_at' => current_time( 'mysql' ) )
			);
		}
	}
}
