import { afterEach, expect, it, vi } from "vitest";
import Fastify from "fastify";
import { Account, Address, Keypair, StrKey, rpc, scValToNative } from "@stellar/stellar-sdk";
import { verifyRegistrationResponse } from "@simplewebauthn/server";
import { createECDH } from "node:crypto";
import { accountArgs, registerSponsor } from "../src/stellar/coopSponsor.js";
import { server } from "../src/stellar/rpc.js";
import { pool } from "../src/db/pool.js";

vi.mock("@stellar/stellar-sdk", async importOriginal => {
  const sdk = await importOriginal<typeof import("@stellar/stellar-sdk")>();
  return {...sdk,rpc:{...sdk.rpc,assembleTransaction:vi.fn()}};
});
vi.mock("../src/db/pool.js",()=>({pool:{query:vi.fn()}}));
vi.mock("../src/stellar/rpc.js",()=>({
  networkPassphrase:"Test SDF Network ; September 2015",
  server:{getAccount:vi.fn(),simulateTransaction:vi.fn(),sendTransaction:vi.fn(),getTransaction:vi.fn()},
}));
vi.mock("@simplewebauthn/server",async importOriginal=>({
  ...await importOriginal<typeof import("@simplewebauthn/server")>(), verifyRegistrationResponse:vi.fn(),
}));
const key = createECDH("prime256v1").generateKeys();
const guardians = Array.from({length:3},()=>Keypair.random().publicKey());
const origin = "https://coop.example.org";
function setup() {
  vi.stubEnv("COOP_PASSKEY_ORIGIN",origin);
  vi.stubEnv("COOP_SPONSOR_SECRET",Keypair.random().secret());
  vi.stubEnv("COOP_ACCOUNT_WASM_HASH","aa".repeat(32));
  vi.stubEnv("COOP_RECOVERY_KEYS",guardians.join(","));
  const app = Fastify();
  registerSponsor(app);
  return app;
}
afterEach(()=>{vi.unstubAllEnvs();vi.restoreAllMocks();vi.clearAllMocks();});

it("binds the lead and two of three guardians to the account constructor",()=>{
  const [config] = accountArgs(key,"coop.example.org",guardians);
  const data = scValToNative(config!);
  expect(data.recovery_threshold).toBe(2);
  expect(data.recovery).toHaveLength(3);
  expect(data.lead.key[0]).toBe("Secp256r1");
  expect(Buffer.from(data.lead.key[1])).toEqual(key);
  expect(()=>accountArgs(key,"coop.example.org",guardians.map(()=>guardians[0]!))).toThrow();
  expect(()=>accountArgs(Buffer.alloc(65),"coop.example.org",guardians)).toThrow();
});

it("rejects mismatched origins and expired challenges before sponsorship",async()=>{
  const app = setup();
  const payload = {challengeId:"expired",credential:{},network:"testnet"};
  const request = {method:"POST" as const,url:"/register/deploy",payload};
  expect((await app.inject(request)).statusCode).toBe(403);
  vi.mocked(pool.query).mockResolvedValueOnce({rows:[]} as never);
  expect((await app.inject({...request,headers:{origin}})).statusCode).toBe(400);
  expect(server.sendTransaction).not.toHaveBeenCalled();
  await app.close();
});

it("waits for both the deployment and native funding before reporting success",async()=>{
  const app = setup();
  const headers = {origin};
  const options = (await app.inject({method:"POST",url:"/register/options",headers})).json();
  expect(options.options.rp.id).toBe("coop.example.org");
  vi.mocked(pool.query).mockResolvedValueOnce({rows:[{challenge:options.options.challenge}]} as never)
    .mockResolvedValueOnce({rowCount:1} as never);
  const cose = Buffer.concat([Buffer.from("a5010203262001215820","hex"),key.subarray(1,33),
    Buffer.from("225820","hex"),key.subarray(33)]);
  vi.mocked(verifyRegistrationResponse).mockResolvedValueOnce({verified:true,registrationInfo:{credential:{publicKey:cose}}} as never);
  vi.mocked(server.getAccount).mockImplementation(async id=>new Account(id,"1") as never);
  vi.mocked(server.simulateTransaction).mockResolvedValue({transactionData:{}} as never);
  vi.spyOn(rpc.Api,"isSimulationSuccess").mockReturnValue(true);
  vi.mocked(rpc.assembleTransaction).mockImplementation(tx=>({build:()=>tx}) as never);
  vi.mocked(server.sendTransaction).mockResolvedValueOnce({status:"PENDING",hash:"deploy"} as never)
    .mockResolvedValueOnce({status:"PENDING",hash:"fund"} as never);
  const address = StrKey.encodeContract(Buffer.alloc(32,1));
  vi.mocked(server.getTransaction).mockResolvedValueOnce({status:"SUCCESS",returnValue:new Address(address).toScVal()} as never)
    .mockResolvedValueOnce({status:"SUCCESS"} as never);
  const res = await app.inject({method:"POST",url:"/register/deploy",headers,
    payload:{challengeId:options.challengeId,credential:{},network:"testnet"}});
  expect(res.json()).toMatchObject({funded:true,address,transactionHash:"fund",deploymentHash:"deploy"});
  expect(verifyRegistrationResponse).toHaveBeenCalledWith(expect.objectContaining({
    expectedOrigin:origin,expectedChallenge:options.options.challenge,requireUserVerification:true,
  }));
  expect(server.sendTransaction).toHaveBeenCalledTimes(2);
  await app.close();
});
