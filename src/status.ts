import { createStore } from "./store";

/** The one-line message under the recording header or the list ("Recording stopped.", errors). */
const status = createStore("");

export const setStatus = status.set;
export const useStatus = status.use;
