// The one source of the program's version facts. Built-ins only: usable before runtime.json is valid.
import manifest from "../../package.json";

/** Program version (package.json of the running code): shown in the console and the basis of release and upgrade decisions. */
export const APP_VERSION: string = manifest.version;

/**
 * Data format version: whether this program can open the existing databases and directories. It changes with the storage
 * format, not with every release.
 *
 * 1: initial MixinBot 0.1.0 layout — application-shared workspace, per-space Durable SQLite (schema 3 / Pi 1.8.0+) under
 * data/conversations, member artifacts under data/state/artifacts, working tmp under data/tmp, stats ledger
 * data/state/stats.sqlite (schema 1), and the state database (directory & push tables).
 */
export const DATA_VERSION = 1;

/**
 * Build identity: the commit the running code was built from, `-dirty` when built from a modified working tree. Set by
 * the image build (Docker ARG) or the Windows launcher; empty when the code runs straight from a checkout.
 */
export const APP_BUILD: string = process.env.APP_BUILD?.trim() ?? "";
