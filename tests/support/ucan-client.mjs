import { randomBytes } from "node:crypto";
import { decode, encode } from "@atproto/lex-cbor";
import { EdDSASigner } from "iso-signatures/signers/eddsa.js";
import { verifier as ecdsa } from "iso-signatures/verifiers/ecdsa.js";
import { verifier as eddsa } from "iso-signatures/verifiers/eddsa.js";
import { Resolver } from "iso-signatures/verifiers/resolver.js";
import { Delegation } from "iso-ucan/delegation";
import * as Envelope from "iso-ucan/envelope";

// A holder of a UCAN grant, as another program is one: iso-ucan reads and signs
// every token. It signs also what it knows to be refused.

export const verifierResolver = new Resolver({ ...eddsa, ...ecdsa });

const inSeconds = (seconds) => Math.floor(Date.now() / 1000) + seconds;

export const pack = (tokens) => {
  const sorted = tokens.map(({ bytes }) => bytes).sort(Buffer.compare);
  return `C${Buffer.from(encode({ "ctn-v1": sorted })).toString("base64url")}`;
};

const unpack = (container) =>
  decode(Buffer.from(container.slice(1), "base64url"))["ctn-v1"];

export const newDelegate = () => EdDSASigner.generate();

/** `chains` are those that end at `signer`, each from its root on. */
function holderOf(signer, subject, uri, chains) {
  const reaches = (command) => (chain) => {
    const { cmd } = chain.at(-1);
    return command === cmd || command.startsWith(`${cmd}/`);
  };
  const chainFor = (command) => chains.find(reaches(command)) ?? chains[0];
  return {
    did: signer.did,
    /** Passes on what the holder has under `cmd`. */
    async delegate(audience, { cmd, pol = [], exp = inSeconds(600) }) {
      const chain = chainFor(cmd);
      const link = await Delegation.create({
        iss: signer,
        aud: audience.did,
        sub: subject,
        cmd,
        pol,
        exp,
      });
      return holderOf(audience, subject, uri, [[...chain, link]]);
    },
    /** The header for one request. */
    async authorize({ command, input, ...overrides }) {
      const chain = chainFor(command);
      const { signature, signaturePayload } = await Envelope.sign({
        spec: "inv",
        signer,
        payload: {
          iss: signer.did,
          sub: subject,
          cmd: command,
          args: { uri, input },
          prf: chain.map(({ cid }) => cid),
          nonce: randomBytes(12),
          exp: inSeconds(120),
          ...overrides,
        },
      });
      const bytes = Envelope.encode({ signature, signaturePayload });
      return `Bearer ${pack([...chain, { bytes }])}`;
    },
  };
}

/** What `createAdminKey` answered for the `did:key` of `signer`. */
export async function openGrant(signer, { keys: [{ hostId }], delegations }) {
  const roots = await Promise.all(
    unpack(delegations).map((bytes) =>
      Delegation.from({ bytes, verifierResolver }),
    ),
  );
  return holderOf(
    signer,
    roots[0].sub,
    `entryway:pds:${hostId}`,
    roots.map((root) => [root]),
  );
}
