import { useSyncExternalStore } from "react";
import type { BabyCareService } from "../domain/baby-care/service";
import type { BabyCareSnapshot } from "../domain/baby-care/types";

export function useBabyCare(service: BabyCareService): BabyCareSnapshot {
  return useSyncExternalStore(
    (listener) => service.subscribe(listener),
    () => service.getSnapshot(),
    () => service.getSnapshot(),
  );
}
