import { expect, it, vi } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { bucket, budget, identity } from "../src/limits.js";
import { digest, verify } from "../src/audit.js";
import { cutoff, erase } from "../src/maintenance.js";
import type { FastifyRequest } from "fastify";
import { pool } from "../src/db/pool.js";

vi.mock("../src/db/pool.js", () => ({ pool: {connect: vi.fn()} }));

it.each([
  ["GET","/commitments","reads",100],["POST","/transactions/submit","submit",20],
  ["POST","/otp/send","otp",5],["POST","/commitments/:id/tx/init","simulate",30],
] as const)("classifies %s %s", (method,url,name,max) => {
  expect(bucket(method,url)).toBe(name);
  const req = {method, routeOptions:{url},ip:"127.0.0.1"} as FastifyRequest;
  expect(identity(req)).toBe("ip:127.0.0.1");
  expect(budget(req)).toBe(max);
  expect(identity(Object.assign(req,{session:{userId:"alice"}}))).toBe("session:alice");
});

it("detects changes to the first, middle or final record and anchored truncation", () => {
  let previous_hash = "";
  const rows = ["1","2","3"].map(id=>{
    const e = {id, actor:"a", route:"POST /", contract:null, request_hash:"x",result:200,occurred:"now",previous_hash};
    previous_hash = digest(e);
    return {...e,hash:previous_hash};
  });
  const anchors = [{event_id:"3",hash:previous_hash}];
  expect(verify(rows,anchors).valid).toBe(true);
  for (const row of rows) {
    expect(verify(rows.map(r=>r===row ? {...r,result:400}:r),anchors).firstBreak).toBe(row.id);
  }
  expect(verify(rows.slice(0,2),anchors).firstBreak).toBe("3");
});

it("signs once at the UTC boundary and leaves newer records alone",async()=>{
  const now = new Date("2026-05-01T00:00:00Z");
  const boundary = cutoff(now,90);
  expect(boundary.toISOString()).toBe("2026-01-31T00:00:00.000Z");
  const members = [-1,0,1].map(ms=>({at:new Date(+boundary+ms), erased:false,member_hash:String(ms),cooperative_address:"coop"}));
  const key = Keypair.random();
  const receipts:string[] = [];
  const query = async (sql:string,args:unknown[])=>{
    if (sql.startsWith("UPDATE")) {
      expect(sql).toContain("c.status='Settled'");
      expect(sql).toContain("m.erased_at IS NULL");
      const rows = members.filter(m=>!m.erased && m.at <= (args[1] as Date));
      rows.forEach(m=>{m.erased=true;});
      return { rows };
    }
    if(sql.startsWith("INSERT")) {
      expect(key.verify(Buffer.from(String(args[2])),Buffer.from(String(args[3]),"base64"))).toBe(true);
      receipts.push(String(args[0]));
    }
    return {rows:[]};
  };
  vi.mocked(pool.connect).mockImplementation((async()=>({query, release:vi.fn()})) as never);
  expect(await erase(key,now)).toBe(2);
  expect(await erase(key,now)).toBe(0);
  expect(receipts).toEqual(["-1","0"]);
});
