import type { FastifyInstance } from "fastify";
import { BadRequestError, NotFoundError } from "./errors.js";
import { createLot, getLot, listLots } from "./lots.js";
import type { ObjectStore } from "./objectStore.js";

export interface LotRouteOptions {
  objectStore: ObjectStore;
}

/** Warehouse lot intake and lookup (#533, #534, #536). */
export async function lotRoutes(app: FastifyInstance, opts: LotRouteOptions) {
  app.post<{ Body: Record<string, unknown> }>("/lots", async (req, reply) => {
    const result = await createLot(req.body ?? {}, opts.objectStore);
    return reply.code(result.replayed ? 200 : 201).send(result.lot);
  });

  app.get<{
    Querystring: { contractId?: string; warehouseAddress?: string; unbound?: string; crop?: string };
  }>("/lots", async (req) => {
    return listLots({
      contractId: req.query.contractId,
      warehouseAddress: req.query.warehouseAddress,
      unbound: req.query.unbound === "true" || req.query.unbound === "1",
      crop: req.query.crop,
    });
  });

  app.get<{ Params: { lotId: string } }>("/lots/:lotId", async (req) => {
    if (!req.params.lotId || req.params.lotId.trim() === "") throw new BadRequestError("lotId is required");
    const lot = await getLot(req.params.lotId);
    if (!lot) throw new NotFoundError(`lot ${req.params.lotId} was not found`);
    return lot;
  });
}
