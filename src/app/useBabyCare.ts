import { useSyncExternalStore } from "react";
import type { BabyCareService } from "../domain/baby-care/service";
import type { BabyCareSnapshotView } from "../domain/baby-care/types";

export function useBabyCare(service: BabyCareService): BabyCareSnapshotView {
  return useSyncExternalStore(
    (listener) => service.subscribe(listener),
    () => service.getSnapshot(),
    () => service.getSnapshot(),
  );
}
