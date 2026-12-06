declare module "*?raw" {
  const content: string;
  export default content;
}

// Injected by vite.config.js: true when building for Tauri (native) targets.
declare const __NATIVE_BUILD__: boolean;
