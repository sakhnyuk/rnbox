// Starting a session only warms the cache. A later catalog request evaluates the installed packages.
export async function sessionUpdates() {
  if (!process.env.RNBOX_UPDATE_SOURCE || process.env.RNBOX_NO_UPDATE_CHECK === '1') return;
  try {
    const { scheduleUpdates } = await import('./updates/index.js');
    const { readInstalledPackages } = await import('./skills/index.js');
    scheduleUpdates({ installed: readInstalledPackages() });
  } catch { /* Advisories cannot change the outcome or output of an existing command. */ }
}
