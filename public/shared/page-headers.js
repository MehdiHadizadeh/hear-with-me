// What both servers send with everything they serve.
//
// Nobody may put these pages in a frame (a room's buttons under someone else's
// page), and a room's address, which is its key, does not leave in a referrer.
// Scripts are left out of the policy on purpose: on phones with an old WebView
// the Android app adds its bridge to the page as an inline script.
export const PAGE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
  'Content-Security-Policy': "frame-ancestors 'none'; base-uri 'self'; object-src 'none'",
};
