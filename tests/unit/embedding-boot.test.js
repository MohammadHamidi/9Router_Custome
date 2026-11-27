import { describe, it, expect, vi, beforeEach } from "vitest";

// embeddingBoot imports the real repos by default; the tests inject fakes, so stub the imports.
vi.mock("@/lib/db/repos/aliasRepo.js", () => ({ getModelAliases: vi.fn(), setModelAlias: vi.fn() }));
vi.mock("@/lib/db/repos/connectionsRepo.js", () => ({ getProviderConnections: vi.fn(), createProviderConnection: vi.fn() }));

import { seedDefaultEmbedding } from "../../src/lib/embeddingBoot.js";

const MODEL = "paraphrase-multilingual-MiniLM-L12-v2";
const env = { EMBEDDING_SERVICE_URL: "http://embeddings:80/v1/", EMBEDDING_SERVICE_MODEL: MODEL };
const quiet = () => {};

let db;
let repo;
beforeEach(() => {
  db = { connections: [], aliases: {} };
  repo = {
    listConnections: vi.fn(async () => db.connections),
    createConnection: vi.fn(async (c) => { db.connections.push(c); return c; }),
    listAliases: vi.fn(async () => db.aliases),
    putAlias: vi.fn(async (a, m) => { db.aliases[a] = m; }),
  };
});

describe("seedDefaultEmbedding (server start)", () => {
  it("creates the connection and the model alias on a fresh install", async () => {
    const r = await seedDefaultEmbedding(env, quiet, repo);
    expect(r).toMatchObject({ seeded: true, connection: true, alias: true });
    expect(db.connections[0]).toMatchObject({
      provider: "selfhosted-embedding",
      authType: "apikey",
      name: "default-embeddings",
      allowOverwrite: false,
      providerSpecificData: { baseUrl: "http://embeddings:80/v1" }, // trailing slash trimmed
    });
    expect(db.aliases[MODEL]).toBe(`selfhosted-embedding/${MODEL}`);
  });

  it("does nothing when the environment is not set", async () => {
    expect(await seedDefaultEmbedding({}, quiet, repo)).toEqual({ seeded: false });
    expect(repo.createConnection).not.toHaveBeenCalled();
    expect(repo.putAlias).not.toHaveBeenCalled();
  });

  it("is idempotent and never overwrites what is already saved", async () => {
    db.connections = [{ name: "default-embeddings", providerSpecificData: { baseUrl: "http://custom:9/v1" } }];
    db.aliases[MODEL] = "voyage-ai/voyage-3";
    const r = await seedDefaultEmbedding(env, quiet, repo);
    expect(r).toMatchObject({ seeded: true, connection: false, alias: false });
    expect(repo.createConnection).not.toHaveBeenCalled();
    expect(repo.putAlias).not.toHaveBeenCalled();
    expect(db.aliases[MODEL]).toBe("voyage-ai/voyage-3");
  });

  it("rejects a URL that is not http(s) and writes nothing", async () => {
    const r = await seedDefaultEmbedding({ ...env, EMBEDDING_SERVICE_URL: "embeddings:80" }, quiet, repo);
    expect(r).toMatchObject({ seeded: false, error: true });
    expect(repo.createConnection).not.toHaveBeenCalled();
  });

  it("never throws when the database fails", async () => {
    repo.listConnections = vi.fn(async () => { throw new Error("db down"); });
    const log = vi.fn();
    const r = await seedDefaultEmbedding(env, log, repo);
    expect(r).toMatchObject({ seeded: false, error: true });
    expect(log.mock.calls[0][0]).toContain("db down");
  });
});
