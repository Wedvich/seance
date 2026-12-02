import type { NetworkSignal } from "@seance/shared";

/** The browser's word on whether this device has a network: off in airplane mode or with no Wi-Fi or data. */
export const browserNetwork: NetworkSignal = {
  online: () => navigator.onLine,
  subscribe: (onChange) => {
    addEventListener("online", onChange);
    addEventListener("offline", onChange);
    return () => {
      removeEventListener("online", onChange);
      removeEventListener("offline", onChange);
    };
  },
};
