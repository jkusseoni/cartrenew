<?php
if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Handles the custom table that stores cart snapshots.
 *
 * Table: {prefix}cartrenew_carts
 * One row per tracked cart (keyed by session/cart hash). Status moves:
 *   tracking -> sent -> recovered (or send_failed / opted_out)
 * Rows are deleted RETENTION_DAYS after the cart's last activity.
 */
class CartRenew_WC_DB {

	/** Days a cart row (and its phone number) is kept after the last cart activity. */
	const RETENTION_DAYS = 30;

	/** Send attempts before a cart is given up as send_failed. */
	const MAX_SEND_ATTEMPTS = 3;

	public static function table_name() {
		global $wpdb;
		return $wpdb->prefix . 'cartrenew_carts';
	}

	public static function create_table() {
		global $wpdb;

		$table_name      = self::table_name();
		$charset_collate = $wpdb->get_charset_collate();

		require_once ABSPATH . 'wp-admin/includes/upgrade.php';

		$sql = "CREATE TABLE {$table_name} (
			id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
			cart_key VARCHAR(191) NOT NULL,
			customer_name VARCHAR(191) NULL,
			phone_number VARCHAR(32) NULL,
			consent TINYINT(1) NOT NULL DEFAULT 0,
			cart_contents LONGTEXT NULL,
			cart_total DECIMAL(12,2) NULL,
			checkout_url TEXT NULL,
			status VARCHAR(20) NOT NULL DEFAULT 'tracking',
			order_id BIGINT UNSIGNED NULL,
			last_activity DATETIME NOT NULL,
			created_at DATETIME NOT NULL,
			sent_at DATETIME NULL,
			restore_token VARCHAR(64) NULL,
			consent_at DATETIME NULL,
			consent_text VARCHAR(255) NULL,
			send_attempts TINYINT UNSIGNED NOT NULL DEFAULT 0,
			PRIMARY KEY  (id),
			KEY cart_key (cart_key),
			KEY restore_token (restore_token),
			KEY status (status),
			KEY phone_number (phone_number)
		) {$charset_collate};";

		dbDelta( $sql );
	}

	/**
	 * Insert or update the tracking row for a given cart_key.
	 */
	public static function upsert_cart( $cart_key, $data ) {
		global $wpdb;
		$table = self::table_name();

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- custom table, no core API available
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.NoCaching -- transient cart data, caching not beneficial
		$existing = $wpdb->get_row(
			$wpdb->prepare(
				"SELECT id, status FROM {$wpdb->prefix}cartrenew_carts WHERE cart_key = %s",
				$cart_key
			)
		);

		$now = current_time( 'mysql' );

		if ( $existing ) {
			// Don't overwrite a cart that's already sent/recovered/opted_out back to "tracking".
			$protected_statuses = array( 'sent', 'recovered', 'opted_out' );
			if ( in_array( $existing->status, $protected_statuses, true ) && empty( $data['status'] ) ) {
				unset( $data['status'] );
			}

			$data['last_activity'] = $now;
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- custom table, no core API available
			// phpcs:ignore WordPress.DB.DirectDatabaseQuery.NoCaching -- transient cart data, caching not beneficial
			$wpdb->update( $table, $data, array( 'id' => $existing->id ) );
			return $existing->id;
		}

		$data['cart_key']      = $cart_key;
		$data['restore_token'] = wp_generate_password( 32, false );
		$data['last_activity'] = $now;
		$data['created_at']    = $now;
		if ( empty( $data['status'] ) ) {
			$data['status'] = 'tracking';
		}

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- custom table, no core API available
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.NoCaching -- transient cart data, caching not beneficial
		$wpdb->insert( $table, $data );
		return $wpdb->insert_id;
	}

	public static function mark_status( $cart_key, $status, $extra = array() ) {
		global $wpdb;
		$table = self::table_name();

		$data = array_merge( array( 'status' => $status ), $extra );
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- custom table, no core API available
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.NoCaching -- transient cart data, caching not beneficial
		$wpdb->update( $table, $data, array( 'cart_key' => $cart_key ) );
	}

	public static function get_cart( $cart_key ) {
		global $wpdb;

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- custom table, no core API available
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.NoCaching -- transient cart data, caching not beneficial
		return $wpdb->get_row(
			$wpdb->prepare(
				"SELECT * FROM {$wpdb->prefix}cartrenew_carts WHERE cart_key = %s",
				$cart_key
			)
		);
	}

	/**
	 * A send that failed for a reason that may pass (network error, CartRenew
	 * 5xx): count the attempt and keep the cart in "tracking" so the next sweep
	 * tries again. Returns the new attempt count.
	 */
	public static function count_failed_attempt( $cart_row ) {
		global $wpdb;

		$attempts = (int) ( isset( $cart_row->send_attempts ) ? $cart_row->send_attempts : 0 ) + 1;
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- custom table, no core API available
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.NoCaching -- transient cart data, caching not beneficial
		$wpdb->update( self::table_name(), array( 'send_attempts' => $attempts ), array( 'id' => $cart_row->id ) );
		return $attempts;
	}

	/**
	 * Deletes rows whose cart has been idle longer than RETENTION_DAYS.
	 * Restore links stop working after 7 days and carts older than 2 days are
	 * never messaged, so older rows only hold personal data.
	 */
	public static function purge_old_rows() {
		global $wpdb;

		$cutoff = self::local_cutoff( self::RETENTION_DAYS * DAY_IN_SECONDS );
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- custom table, no core API available
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.NoCaching -- deleting expired rows
		return (int) $wpdb->query(
			$wpdb->prepare(
				"DELETE FROM {$wpdb->prefix}cartrenew_carts WHERE last_activity < %s LIMIT 1000",
				$cutoff
			)
		);
	}

	/**
	 * Rows belonging to a person, for the WordPress personal-data exporter and
	 * eraser: by cart key (logged-in user or the key saved on their orders)
	 * and by the last 10 digits of their phone numbers.
	 */
	public static function find_for_person( $cart_keys, $phones ) {
		global $wpdb;

		$where = array();
		$args  = array();

		$cart_keys = array_values( array_unique( array_filter( array_map( 'strval', (array) $cart_keys ) ) ) );
		if ( $cart_keys ) {
			$where[] = 'cart_key IN (' . implode( ',', array_fill( 0, count( $cart_keys ), '%s' ) ) . ')';
			$args    = array_merge( $args, $cart_keys );
		}

		$tails = array();
		foreach ( (array) $phones as $phone ) {
			$digits = preg_replace( '/\D+/', '', (string) $phone );
			if ( strlen( $digits ) >= 8 ) {
				$tails[] = substr( $digits, -10 );
			}
		}
		$tails = array_values( array_unique( $tails ) );
		if ( $tails ) {
			$where[] = 'RIGHT(phone_number, 10) IN (' . implode( ',', array_fill( 0, count( $tails ), '%s' ) ) . ')';
			$args    = array_merge( $args, $tails );
		}

		if ( ! $where ) {
			return array();
		}

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching, WordPress.DB.PreparedSQL.InterpolatedNotPrepared -- placeholders built above, values passed to prepare().
		return (array) $wpdb->get_results( $wpdb->prepare( "SELECT * FROM {$wpdb->prefix}cartrenew_carts WHERE " . implode( ' OR ', $where ) . ' LIMIT 500', $args ) );
	}

	public static function delete_rows( $ids ) {
		global $wpdb;

		$ids = array_values( array_filter( array_map( 'absint', (array) $ids ) ) );
		if ( ! $ids ) {
			return 0;
		}

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.DirectDatabaseQuery.NoCaching, WordPress.DB.PreparedSQL.InterpolatedNotPrepared -- placeholders built from the id count.
		return (int) $wpdb->query( $wpdb->prepare( "DELETE FROM {$wpdb->prefix}cartrenew_carts WHERE id IN (" . implode( ',', array_fill( 0, count( $ids ), '%d' ) ) . ')', $ids ) );
	}

	/**
	 * "$seconds ago" as a DATETIME string in the site's local time.
	 *
	 * last_activity is stored with current_time( 'mysql' ), i.e. local time
	 * (UTC + gmt_offset), so the offset is ADDED to the UTC timestamp.
	 */
	public static function local_cutoff( $seconds ) {
		$offset = (int) round( (float) get_option( 'gmt_offset' ) * HOUR_IN_SECONDS );
		return gmdate( 'Y-m-d H:i:s', time() + $offset - (int) $seconds );
	}

	public static function get_by_token( $token ) {
		global $wpdb;

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- custom table, no core API available
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.NoCaching -- transient cart data, caching not beneficial
		return $wpdb->get_row(
			$wpdb->prepare(
				"SELECT * FROM {$wpdb->prefix}cartrenew_carts WHERE restore_token = %s LIMIT 1",
				$token
			)
		);
	}

	/**
	 * Rows created before restore links existed have no token yet.
	 */
	public static function ensure_token( $cart_row ) {
		global $wpdb;

		if ( ! empty( $cart_row->restore_token ) ) {
			return $cart_row->restore_token;
		}

		$token = wp_generate_password( 32, false );
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- custom table, no core API available
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.NoCaching -- transient cart data, caching not beneficial
		$wpdb->update( self::table_name(), array( 'restore_token' => $token ), array( 'id' => $cart_row->id ) );
		return $token;
	}

	/**
	 * Carts eligible for the abandonment webhook:
	 * has phone + consent, still "tracking", inactive for >= $minutes.
	 */
	public static function get_abandoned_carts( $minutes = 20, $limit = 50 ) {
		global $wpdb;

		$cutoff = self::local_cutoff( $minutes * 60 );

		// Don't message very old carts (e.g. after a paused period or an outage).
		$oldest = self::local_cutoff( 2 * DAY_IN_SECONDS );

		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.DirectQuery -- custom table, no core API available
		// phpcs:ignore WordPress.DB.DirectDatabaseQuery.NoCaching -- transient cart data, caching not beneficial
		return $wpdb->get_results(
			$wpdb->prepare(
				"SELECT * FROM {$wpdb->prefix}cartrenew_carts
				 WHERE status = %s
				 AND consent = %d
				 AND phone_number IS NOT NULL AND phone_number != %s
				 AND last_activity <= %s
				 AND last_activity >= %s
				 ORDER BY last_activity ASC
				 LIMIT %d",
				'tracking',
				1,
				'',
				$cutoff,
				$oldest,
				$limit
			)
		);
	}
}
