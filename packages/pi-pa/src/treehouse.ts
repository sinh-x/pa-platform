// The Treehouse client lives in pa-core so every runtime can use it (PAP-406).
// This re-export keeps existing pi-pa importers compiling.
export {
  TreehouseClient, deriveTreehouseLeaseHolder, MAX_TREEHOUSE_JSON_BYTES, TREEHOUSE_TIMEOUT_MS, SUPPORTED_TREEHOUSE_VERSION,
  type TreehouseClientOptions, type TreehouseCommandResult, type TreehouseCommandRunner, type TreehouseLeaseEvidence, type TreehouseStatusEntry,
} from "@pa-platform/pa-core";
