// Community CLI and Expo loaders read different exports of this ESM config.
export const dependency = {
  platforms: { ios: { configurations: ['Debug'] }, android: { buildTypes: ['debug'] } },
};
export default { dependency };
