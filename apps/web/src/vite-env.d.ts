/// <reference types="vite/client" />

interface ImportMetaEnv {
  readonly VITE_ORBIT_API?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
