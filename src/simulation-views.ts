import type { Simulation } from "./lite-catalog.ts";
import { createSignatureView } from "./signature-example-view.ts";
import { createSharedKeyView } from "./shared-key-example-view.ts";
import { createDdosView } from "./ddos-view.ts";
import { createSessionView } from "./session-example-view.ts";
import { createScytaleView } from "./scytale-view.ts";
import { createPhishingView } from "./phishing-example-view.ts";
import { createWillView } from "./will-example-view.ts";
import { createPaddingView } from "./padding-example-view.ts";

export const simulationViews: Record<Simulation["id"], (signal: AbortSignal, title: string) => HTMLElement> = {
  ddos: createDdosView,
  "session-volee": createSessionView,
  scytale: createScytaleView,
  phishing: createPhishingView,
  testament: createWillView,
  "blocs-bourrage": createPaddingView,
  "cle-partagee": createSharedKeyView,
  signature: createSignatureView,
};
