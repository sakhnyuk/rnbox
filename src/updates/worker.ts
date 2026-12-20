import { finish, owns } from './cache.js';
import { fetchRelease, source } from './source.js';

// Bound even a stuck DNS lookup. No parent IPC or access to the project's environment.
const watchdog = setTimeout(() => process.exit(1), 4000);
watchdog.unref();
try {
  const home = process.env.RNBOX_HOME;
  const id = process.env.RNBOX_UPDATE_ID;
  const config = source(process.env);
  if (home && id && typeof config === 'object') {
    const location = { home, source: config };
    if (owns(location, id, Date.now())) {
      const manifest = await fetchRelease(config).catch(() => undefined);
      finish(location, id, Date.now(), manifest);
    }
  }
} catch { process.exitCode = 1; }
