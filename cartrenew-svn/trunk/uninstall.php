<?php
/**
 * Runs when the plugin is deleted from the Plugins screen.
 * Removes the cart snapshot table (it holds customer phone numbers), settings
 * and scheduled jobs — on every site of a multisite network.
 */
if ( ! defined( 'WP_UNINSTALL_PLUGIN' ) ) {
	exit;
}

function cartrenew_wc_uninstall_site() {
	global $wpdb;

	// phpcs:ignore WordPress.DB.DirectDatabaseQuery.SchemaChange, WordPress.DB.DirectDatabaseQuery.DirectQuery, WordPress.DB.PreparedSQL.InterpolatedNotPrepared -- plugin-owned table, removed on uninstall.
	$wpdb->query( "DROP TABLE IF EXISTS {$wpdb->prefix}cartrenew_carts" );

	delete_option( 'cartrenew_wc_settings' );
	delete_option( 'cartrenew_wc_db_version' );
	delete_transient( 'cartrenew_wc_activation_redirect' );
	delete_transient( 'cartrenew_wc_limit_reached' );
	delete_transient( 'cartrenew_wc_purged_recently' );
	wp_clear_scheduled_hook( 'cartrenew_wc_check_abandoned' );
	wp_unschedule_hook( 'cartrenew_wc_report_order' );

	if ( function_exists( 'as_unschedule_all_actions' ) ) {
		as_unschedule_all_actions( 'cartrenew_wc_report_order' );
	}
}

if ( is_multisite() ) {
	$cartrenew_site_ids = get_sites(
		array(
			'fields' => 'ids',
			'number' => 0,
		)
	);
	foreach ( $cartrenew_site_ids as $cartrenew_site_id ) {
		switch_to_blog( $cartrenew_site_id );
		cartrenew_wc_uninstall_site();
		restore_current_blog();
	}
} else {
	cartrenew_wc_uninstall_site();
}
