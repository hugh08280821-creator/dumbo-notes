// The laptop's own copy of the app (served by the laptop server at http://localhost:8764)
// only shows the notes: writing happens on the iPad.
export const VIEWER = location.port === '8764' && /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
