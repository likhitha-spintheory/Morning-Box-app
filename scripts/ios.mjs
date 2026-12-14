// Prepares the Morning Box iPhone app (Capacitor) for building:
//
//   npm run ios                                   # points at https://morningbox.ae (release)
//   MB_APP_URL=https://dev.morningbox.ae npm run ios
//
// Writes the app settings, builds the web assets and copies them and the plugins into ios/.
// Runs on any system. The build itself needs Xcode (a Mac): Codemagic does it in the cloud
// with codemagic.yaml, so no Mac of our own is needed.
import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { writeCapConfig, writeOfflinePage } from './cap-config.mjs';

const url = process.env.MB_APP_URL || 'https://morningbox.ae';
if (!url.startsWith('https://')) { console.error('[ios] The iPhone app needs an https:// MB_APP_URL.'); process.exit(1); }
const release = process.env.MB_IOS_DEBUG !== '1';
const run = cmd => execSync(cmd, { stdio: 'inherit' });

writeCapConfig(url, { release });
console.log(`[ios] app URL: ${url}${release ? '' : ' (web inspector on)'}`);
run('npx vite build');
writeOfflinePage(url);
run('npx cap sync ios');
/* On Windows the CLI writes the plugin paths with backslashes, which Swift can't read: use forward slashes. */
const pkg = 'ios/App/CapApp-SPM/Package.swift';
writeFileSync(pkg, readFileSync(pkg, 'utf8').replace(/path: "([^"]+)"/g, (_, p) => `path: "${p.replace(/\\/g, '/')}"`));
console.log('[ios] ready: ios/App/App.xcodeproj');
