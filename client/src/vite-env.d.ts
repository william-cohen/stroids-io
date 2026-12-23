/// <reference types="vite/client" />

interface ImportMetaEnv {
    /** Socket.io server URL; defaults to http://<page hostname>:<DEFAULT_SERVER_PORT>. */
    readonly VITE_SERVER_URL?: string;
}

interface ImportMeta {
    readonly env: ImportMetaEnv;
}
