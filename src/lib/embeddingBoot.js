import { getModelAliases, setModelAlias } from "@/lib/db/repos/aliasRepo.js";
import { getProviderConnections, createProviderConnection } from "@/lib/db/repos/connectionsRepo.js";

const PROVIDER = "selfhosted-embedding";
const CONNECTION_NAME = "default-embeddings";

/**
 * Deploy-time default embedding service. When the stack runs the `embeddings` container, compose
 * passes EMBEDDING_SERVICE_URL (and the model name) so every API user can call the model without
 * anyone opening the dashboard.
 *
 * It only SEEDS: a connection or alias that already exists (created here earlier or edited in the
 * dashboard) is left alone, so a change made in the UI survives the next restart.
 *
 * The seeded connection only records where the server is. The API key stored with it is a
 * placeholder: the embeddings container is not published outside the Docker network.
 *
 * Never throws: a problem here must not stop the server from starting.
 */
export async function seedDefaultEmbedding(env = process.env, log = console.log, repo = {}) {
  const {
    listConnections = getProviderConnections,
    createConnection = createProviderConnection,
    listAliases = getModelAliases,
    putAlias = setModelAlias,
  } = repo;

  const baseUrl = String(env?.EMBEDDING_SERVICE_URL ?? "").trim().replace(/\/$/, "");
  const model = String(env?.EMBEDDING_SERVICE_MODEL ?? "").trim();
  if (!baseUrl || !model) return { seeded: false };
  if (!/^https?:\/\//.test(baseUrl)) {
    log(`[Embeddings] EMBEDDING_SERVICE_URL ignored: it must start with http:// or https://`);
    return { seeded: false, error: true };
  }

  try {
    const result = { seeded: true, connection: false, alias: false };

    const existing = await listConnections({ provider: PROVIDER });
    if (!existing.some((c) => c.name === CONNECTION_NAME)) {
      await createConnection({
        provider: PROVIDER,
        authType: "apikey",
        name: CONNECTION_NAME,
        apiKey: "local-embeddings",
        isActive: true,
        allowOverwrite: false,
        providerSpecificData: { baseUrl },
      });
      result.connection = true;
    }

    const aliases = await listAliases();
    if (!aliases[model]) {
      await putAlias(model, `${PROVIDER}/${model}`);
      result.alias = true;
    }

    if (result.connection || result.alias) {
      log(`[Embeddings] default model "${model}" configured from the environment`);
    }
    return result;
  } catch (e) {
    log(`[Embeddings] could not seed the default embedding model: ${e?.message || e}`);
    return { seeded: false, error: true };
  }
}
