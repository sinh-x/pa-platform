// Mirror the declarations in runtime/selected-pi-host.mjs for tests only.
// These markers establish neither package trust nor runtime behavior.
const required = {
  PA_READ_PUBLICATION_VERSION: 'pa-read-publication/v1',
  PA_EXTENSION_PATH_FILTER_VERSION: 'pa-extension-path-filter/v1',
  PA_WORKSPACE_PRIVATE_STREAM_VERSION: 'pa-workspace-private-stream/v1',
};

export function missingPiInterfaces(host) {
  return Object.keys(required).filter(name => host?.[name] !== required[name]);
}
