import type { WorkbenchApi } from "../../preload";

declare global {
  interface Window {
    workbench: WorkbenchApi;
  }
}

export {};
