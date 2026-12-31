import hardhatToolboxViemPlugin from "@nomicfoundation/hardhat-toolbox-viem";
import hardhatUpgrades from "@openzeppelin/hardhat-upgrades";
import { configVariable, defineConfig } from "hardhat/config";

export default defineConfig({
  plugins: [hardhatToolboxViemPlugin, hardhatUpgrades],
  verify: {
    etherscan: {
      apiKey: configVariable("ETHERSCAN_API_KEY"),
    },
  },
  solidity: {
    profiles: {
      // Same settings as production: tests exercise the bytecode that gets deployed, and the
      // unoptimized V5 exceeds the 24 KB contract size limit.
      default: {
        version: "0.8.28",
        settings: {
          optimizer: {
            enabled: true,
            runs: 200,
          },
        },
      },
      production: {
        version: "0.8.28",
        settings: {
          optimizer: {
            enabled: true,
            runs: 200,
          },
        },
      },
    },
  },
  networks: {
    hardhatOp: {
      type: "edr-simulated",
      chainType: "op",
    },
    baseSepolia: {
      type: "http",
      chainType: "op",
      chainId: 84532,
      url: process.env.BASE_SEPOLIA_RPC_URL ?? "https://sepolia.base.org",
      accounts: process.env.BASE_SEPOLIA_PRIVATE_KEY
        ? [process.env.BASE_SEPOLIA_PRIVATE_KEY]
        : [configVariable("BASE_SEPOLIA_PRIVATE_KEY")],
    },
    baseMainnet: {
      type: "http",
      chainType: "op",
      chainId: 8453,
      url: process.env.BASE_MAINNET_RPC_URL ?? "https://mainnet.base.org",
      accounts: process.env.BASE_MAINNET_PRIVATE_KEY
        ? [process.env.BASE_MAINNET_PRIVATE_KEY]
        : [configVariable("BASE_MAINNET_PRIVATE_KEY")],
    },
  },
});
