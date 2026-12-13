/**
 * config.ts - small app-wide constants that are not secrets and are not tied to a
 * single feature module.
 */



export const CONTACT_EMAIL = 'support@postmine.tech';



export const FORWARD_INBOUND_TO = 'inbox@example.invalid';

/**
 * Build a `mailto:` href with a URL-encoded subject + body.
 *
 * Uses encodeURIComponent (RFC 6068: spaces become %20, not '+') so the
 * prefilled text renders verbatim in the user's mail client instead of showing
 * literal '+' characters.
 */

