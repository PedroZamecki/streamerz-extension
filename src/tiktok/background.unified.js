// Entry of the build that includes the optional moderation bridge (Chromium only).
import { createBridge } from "./bridge.js";
import { createState } from "./state.js";
import { createIntegrated } from "../moderation/integrated.js";

const state = createState();
const moderation = createIntegrated({ ext: chrome, state });
createBridge({ ext: chrome, state, moderation }).start();
moderation.start();
