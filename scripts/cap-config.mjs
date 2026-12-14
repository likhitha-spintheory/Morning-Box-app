// The Capacitor app settings shared by the Android (scripts/apk.mjs) and iPhone (scripts/ios.mjs) builds,
// and the offline page both apps show when the server can't be reached.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function capConfig(url, { release = false } = {}) {
  const cleartext = url.startsWith('http://');
  return {
    appId: 'ae.morningbox.app',
    appName: 'Morning Box',
    webDir: 'dist',
    backgroundColor: '#FBF7EF',
    /* Card payments (Stripe Checkout) open inside the app and come back to it. */
    server: { url, cleartext, androidScheme: 'https', errorPath: 'offline.html', allowNavigation: ['checkout.stripe.com', '*.stripe.com'] },
    android: { webContentsDebuggingEnabled: !release, allowMixedContent: false },
    /* The page runs edge to edge (viewport-fit=cover); the web app pads itself with env(safe-area-inset-*). */
    ios: { contentInset: 'never', webContentsDebuggingEnabled: !release },
    plugins: { SystemBars: { insetsHandling: 'css', style: 'LIGHT' } }
  };
}

export function writeCapConfig(url, opts) {
  writeFileSync('capacitor.config.json', JSON.stringify(capConfig(url, opts), null, 2) + '\n');
}

/** Shown instead of a blank screen when the server can't be reached. Call after `vite build`. */
export function writeOfflinePage(url) {
  const logo = `data:image/png;base64,${readFileSync(join('public', 'icons', 'morning-box-192.png')).toString('base64')}`;
  writeFileSync(join('dist', 'offline.html'), readFileSync(join('scripts', 'offline.html'), 'utf8')
    .replace('__MB_APP_URL__', url).replace('icons/morning-box-192.png', logo));
}
