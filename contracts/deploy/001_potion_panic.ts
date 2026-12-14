import { DeployFunction } from "hardhat-deploy/types";
import { HardhatRuntimeEnvironment } from "hardhat/types";
import * as fs from "fs";
import * as path from "path";

/**
 * Deploys PotionPanicRealms + PotionPanicSeasons and wires them together.
 *
 * Environment (all optional except ATTESTOR_ADDRESS on Sepolia):
 *   ATTESTOR_ADDRESS        public address of the game server's attestation key (NOT its private key)
 *   CONFIDENTIAL_TOKEN      ERC-7984 token; default on Sepolia = official cUSDTMock from the Zama registry
 *   WINNER_BPS / WEEKLY_BPS prize split (monthly = remainder); default 8000 / 1500 (=> monthly 500)
 *   MAX_ENTRY               max entry in token base units; default 5_000_000 (5 tokens at 6 decimals)
 *   SEASON_WEEKLY_SECONDS   default 604800 (7 days)
 *   SEASON_MONTHLY_SECONDS  default 2592000 (30 days)
 *   SEASON_RANKING_DELAY    default 3600
 *   SEASON_MIN_MATCHES      default 3
 */
const SEPOLIA_CUSDT_MOCK = "0x4E7B06D78965594eB5EF5414c357ca21E1554491";
const SEPOLIA_WRAPPERS_REGISTRY = "0x2f0750Bbb0A246059d80e94c454586a7F27a128e";

const func: DeployFunction = async function (hre: HardhatRuntimeEnvironment) {
  const { deployer } = await hre.getNamedAccounts();
  const { deploy } = hre.deployments;
  const env = process.env;
  const isSepolia = hre.network.name === "sepolia";

  let token = env.CONFIDENTIAL_TOKEN || "";
  if (!token) {
    if (isSepolia) token = SEPOLIA_CUSDT_MOCK;
    else token = (await deploy("TestConfidentialToken", { from: deployer, log: true })).address;
  }
  if (isSepolia) {
    const registry = await hre.ethers.getContractAt(
      ["function isConfidentialTokenValid(address) view returns (bool)"],
      SEPOLIA_WRAPPERS_REGISTRY,
    );
    const valid = await registry.isConfidentialTokenValid(token).catch(() => false);
    console.log(`Confidential token ${token} valid in official Sepolia registry: ${valid}`);
    if (!valid && !env.ALLOW_UNREGISTERED_TOKEN) throw new Error("token not in the official registry");
  }

  const attestor = env.ATTESTOR_ADDRESS || (isSepolia ? "" : deployer);
  if (!attestor) throw new Error("Set ATTESTOR_ADDRESS (the game server's public attestation address)");

  const realms = await deploy("PotionPanicRealms", {
    from: deployer,
    args: [
      token,
      attestor,
      Number(env.WINNER_BPS || 8000),
      Number(env.WEEKLY_BPS || 1500),
      BigInt(env.MAX_ENTRY || 5_000_000),
    ],
    log: true,
  });
  const seasons = await deploy("PotionPanicSeasons", {
    from: deployer,
    args: [
      token,
      realms.address,
      Number(env.SEASON_WEEKLY_SECONDS || 7 * 24 * 3600),
      Number(env.SEASON_MONTHLY_SECONDS || 30 * 24 * 3600),
      Number(env.SEASON_RANKING_DELAY || 3600),
      Number(env.SEASON_MIN_MATCHES || 3),
      15,
      40,
      2,
    ],
    log: true,
  });

  const realmsC = await hre.ethers.getContractAt("PotionPanicRealms", realms.address);
  if ((await realmsC.seasons()) === hre.ethers.ZeroAddress) {
    const tx = await realmsC.setSeasons(seasons.address);
    console.log(`setSeasons tx: ${tx.hash}`);
    await tx.wait();
  }

  const { chainId } = await hre.ethers.provider.getNetwork();
  const out = {
    network: hre.network.name,
    chainId: Number(chainId),
    token,
    realms: realms.address,
    seasons: seasons.address,
    attestor,
    deployer,
    realmsTx: realms.transactionHash,
    realmsBlock: realms.receipt?.blockNumber ?? null, // where event reads start (no receipt lookup needed)
    seasonsTx: seasons.transactionHash,
    deployedAt: new Date().toISOString(),
  };
  const dir = path.join(__dirname, "..", "..", "web", "config");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `deployment.${hre.network.name}.json`), JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out, null, 2));
};

export default func;
func.id = "deploy_potion_panic";
func.tags = ["PotionPanic"];
