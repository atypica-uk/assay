import {
  definePlugin,
  type EventSink,
  type FoundryPlugin,
  type SinkEvent,
} from "@atypica/foundry";
import type { ReviewTelemetry } from "./collector.js";

/** Foundry plugin id for the in-process telemetry sink. */
export const TELEMETRY_PLUGIN_ID = "atypica.assay.telemetry";
/** Sink id inside the telemetry plugin. */
export const TELEMETRY_SINK_ID = "assay.telemetry";

/** Wraps a collector as a Foundry event-sink plugin; failures are isolated. */
export function createTelemetryPlugin(telemetry: ReviewTelemetry): FoundryPlugin {
  const sink: EventSink = {
    id: TELEMETRY_SINK_ID,
    scopes: ["workflow", "run"],
    onEvent(event: SinkEvent) {
      try {
        telemetry.observeSinkEvent(event);
      } catch {
        // A sink failure must never fail the review.
      }
    },
    close() {},
  };
  return definePlugin({
    id: TELEMETRY_PLUGIN_ID,
    apiVersion: 1,
    sinks: [sink],
  });
}
