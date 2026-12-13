<?php
if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Runs every 5 minutes (registered in the main plugin file). Finds carts
 * that have gone quiet past the configured wait time, with phone + consent
 * present, and hands each one to CartRenew_WC_API. A cart is sent once
 * (marked 'sent'); a network error or CartRenew 5xx is retried on the next
 * sweeps, up to CartRenew_WC_DB::MAX_SEND_ATTEMPTS, and a 4xx marks it
 * 'send_failed' straight away.
 *
 * Also deletes old cart rows once a day and sends paid-order reports.
 */
class CartRenew_WC_Cron {

	const REPORT_HOOK         = 'cartrenew_wc_report_order';
	const REPORT_MAX_ATTEMPTS = 3;
	const PURGE_FLAG          = 'cartrenew_wc_purged_recently';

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

		if ( CartRenew_WC_API::is_retryable( $result ) && $attempt < self::REPORT_MAX_ATTEMPTS ) {
			self::queue_order_report( $order_id, $attempt + 1, 10 * MINUTE_IN_SECONDS * $attempt );
			return;
		}

		cartrenew_wc_log( 'order report failed for order ' . absint( $order_id ) . ': ' . $result->get_error_message() );
	}

	private static function maybe_purge() {
		if ( get_transient( self::PURGE_FLAG ) ) {
			return;
		}
		set_transient( self::PURGE_FLAG, 1, DAY_IN_SECONDS );
		CartRenew_WC_DB::purge_old_rows();
	}

	public static function run() {
		self::maybe_purge();

		$settings = CartRenew_WC_Settings::get_settings();
		if ( empty( $settings['enabled'] ) ) {
			return;
		}

		// Not connected yet: leave carts in "tracking" so they are sent once the
		// merchant saves their Store ID + API key (instead of burning them as failed).
		if ( empty( $settings['store_id'] ) || empty( $settings['api_key'] ) ) {
			return;
		}

		// Free message limit already hit: stop calling the API until it is lifted
		// (the flag expires on its own, so sending resumes after an upgrade).
		if ( get_transient( CartRenew_WC_Settings::LIMIT_FLAG ) ) {
			return;
		}

		$minutes = ! empty( $settings['abandon_minutes'] ) ? absint( $settings['abandon_minutes'] ) : 20;
		$carts   = CartRenew_WC_DB::get_abandoned_carts( $minutes );

		foreach ( $carts as $cart ) {
			$result = CartRenew_WC_API::send_abandoned_cart( $cart );

			if ( is_wp_error( $result ) && 'cartrenew_trial_limit' === $result->get_error_code() ) {
				// Leave this cart (and the rest) untouched; only pause sending.
				set_transient( CartRenew_WC_Settings::LIMIT_FLAG, 1, 6 * HOUR_IN_SECONDS );
				break;
			}

			if ( is_wp_error( $result ) ) {
				$retry = CartRenew_WC_API::is_retryable( $result )
					&& CartRenew_WC_DB::count_failed_attempt( $cart ) < CartRenew_WC_DB::MAX_SEND_ATTEMPTS;

				if ( ! $retry ) {
					CartRenew_WC_DB::mark_status(
						$cart->cart_key,
						'send_failed',
						array( 'sent_at' => current_time( 'mysql' ) )
					);
				}
				cartrenew_wc_log( 'send failed for cart ' . $cart->cart_key . ( $retry ? ' (will retry)' : '' ) . ': ' . $result->get_error_message() );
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
