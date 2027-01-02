/**
 * Type d'une ligne de log (filtres de la page « Logs ») : six types, plus un niveau (erreur, avertissement, information).
 * Le type vient de la clé de traduction de la ligne (« log.plex_playlist_x… »), donc le même dans toutes les langues ;
 * une ligne sans clé (bibliothèque, plugin) est classée d'après son texte. Première règle qui correspond.
 *
 *   search   : recherches (Soulseek, catalogues, liens collés, reconnaissance audio)
 *   download : téléchargements, import par lot, envois de fichiers
 *   failure  : échecs et relances
 *   filing   : rangement dans la bibliothèque (Beets, tags, genres, pochettes, suppressions)
 *   server   : serveur musical, playlists, lecture, podcasts
 *   system   : démarrage, réglages, sécurité, Telegram, plugins, connexion Soulseek, performances
 */
const KINDS = ['search', 'download', 'failure', 'filing', 'server', 'system'];

const KEY_RULES = [
  ['download', /^(start_refused|states_x|user_x_added|x_x_didn_t_give|x_position)/],
  ['search', /^(new_soulseek_search|error_fetching_album)/],
  ['filing', /^(can_t_add_x|error_track_x_not_found|tools_x)/],
  ['server', /^(can_t_save_the_playlists|discovery_)/],
  ['filing', /^comp_out_/],
  ['system', /^slskd_key_/],
  ['system', /^(covers_1_min|slskd_api_queried|slskd_server_request)/],
  ['system', /^(perf_|plugin_|local_assistant_|whisper_|dictation_|security_|session|sign_in_|two_factor_|recovery_code|wrong_code_on|setup_wizard|settings_|installation_|authentication_|api_key_|external_api_|interface_language|options_saved|csp_|musicamp_server|web_client|wrong_current_password|to_enter_on_the_installation|obsolete_lite|automatic_sleep|connected_to_|connecting|connection_|trying_to_connect|slskd_(put_to_sleep|woken|reconnected|forced|reason)|can_t_(put_slskd|wake_slskd)|start_refused|failures_summary|test_summary|tools_state|clear_the_screen|cop(y|ied)|can_t_copy|export_log|download_the_displayed|live_logs|nothing_to_export|error_x_x|telegram_(bot|error|listening|message_ignored|sending)|error_(writing|editing)_|x_telegram|x_connected_from|library_profiles?_|active_library|profile_)/],
  ['failure', /(^|_)(failures?|retry|retries|retried)(_|$)|^(new_failure|x_put_back_in_failures|soulseek_disconnected_retry|fallback_tried|queued_retry|checking_in_progress|attempt_x)/],
  ['server', /^(plex|jellyfin|emby|navidrome|playlist|playlists|podcasts?|playback|features_|analysis_|artists_|similarity|custom_playlist|recommend|error_adding_to_a_playlist|library_scan|x_library_scan|x_scan|x_catch_up|x_x_a_catch_up|x_error_during_the|cover_preloading|album_art_refreshed|kept_tracks)|_scan(_|$)/],
  ['filing', /beets|_tags?(_|$)|^tags?(_|$)|genre|cover|^(album_(artist|x_(put|filed|not_filed|file|x$|x_track_s_already|x_track_s_with))|image_cache|manual_move|missing_track_filed|registered|file_deleted|can_t_(delete|partially|file|replace|check_the_dest|clean)|deletion_|empt(y|ied)_|history_x|error_(deleting|file|during_beets|while_cleaning)|download_deleted|download_deletion|temporary_|incomplete_temporary|automatic_purge|location_|deststdout|website_watermark|wrong_track|x_not_(renamed|put)|reread|sanitization|metadata_|musicbrainz_tags|running_|abandoned|uploads_cleanup|all_the_album|x_official|noun_albums|promo_)/],
  ['download', /^(batch_import|upload|import_of|album_(download|selected|x|x_in)|album_x|download|slskd_(download|global|note|old|x_transfer|auto)|files_added|file_x_gone|peer_|source_|no_backup_source|unlimited_wait|tracker|queued|x_(download|queued|still|not_put|requested|x_at|track_s|falling_back|new_attempt)|error_(while_triggering|during_the_slskd|can_t)|track_x|track_selected|all_|already_in|tracks_already|telegram_(auto|request)|quality_fallback|nothing_in|no_source_with|nobody_has|handling_failure|rejected)/],
  ['search', /search|soulseek|slskd|soundcloud|youtube|spotify|bandcamp|shazam|deezer|itunes|musicbrainz|audio_recognition|electronic|results?(_|$)|metadata|error_reading|url_extraction|the_page|no_(album|file|official)|officialtracks|looking_for|display_|telegram|year_range|tracks_were_found|x_x_candidate|preview|unresolved|sending_the_wildcard|can_t_(fetch|get|read)|related|can_t_dynamically|soulseek/]
];
const TEXT_RULES = [
  ['server', /\b(plex|jellyfin|emby|navidrome|playlists?|podcasts?)\b/i],
  ['filing', /\b(beets?|tags?|taglib|id3|musicbrainz)\b/i],
  ['search', /recherche|search/i],
  ['download', /t[ée]l[ée]charge|download|import par lot/i]
];
const kinds = new Map();
function ofKey(key) {
  const k = key.replace(/^log\./, '');
  if (!kinds.has(k)) kinds.set(k, (KEY_RULES.find(([, re]) => re.test(k)) || ['system'])[0]);
  return kinds.get(k);
}
const ofText = (text) => (TEXT_RULES.find(([, re]) => re.test(text)) || ['system'])[0];
/** 'error' | 'warn' | 'info', d'après l'icône de la ligne (la même dans toutes les langues), sinon d'après sa clé. */
function levelOf(text, key = '') {
  const head = String(text).trimStart().slice(0, 12);
  if (/[❌💥🛑🚫🔴]/u.test(head) || /^log\.(error_|image_cache_error|album_search_error)/.test(key)) return 'error';
  return head.includes('⚠') || /(can_t|failed|impossible)/.test(key) ? 'warn' : 'info';
}

module.exports = { KINDS, ofKey, ofText, levelOf };
