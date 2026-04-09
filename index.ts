import * as pulumi from "@pulumi/pulumi";
import * as docker from "@pulumi/docker";

// ── Config ─────────────────────────────────────────────
const config = new pulumi.Config("gitea-dash");
const domainName = config.require("domain");
const giteaToken = config.requireSecret("giteaToken");

// ── Volume ─────────────────────────────────────────────
const dataVolume = new docker.Volume("gitea-dash-data", {
    name: "gitea-dash-data",
});

// ── Build Image ────────────────────────────────────────
const image = new docker.Image("gitea-dash-image", {
    imageName: "gitea-dash:latest",
    build: {
        context: ".",
        dockerfile: "Dockerfile",
        platform: "linux/arm64",
    },
    skipPush: true,
});

// ── Container ──────────────────────────────────────────
const container = new docker.Container("gitea-dash-container", {
    name: "gitea-dash",
    image: image.imageName,

    volumes: [
        { volumeName: dataVolume.name, containerPath: "/app/data" },
    ],

    envs: [
        pulumi.interpolate`GITEA_TOKEN=${giteaToken}`,
        pulumi.interpolate`GITEA_HOST=${config.require("giteaHost")}`,
        pulumi.interpolate`GITEA_OWNER=${config.get("giteaOwners") || ""}`,
    ],

    labels: [
        { label: "caddy", value: domainName },
        { label: "caddy.reverse_proxy", value: "{{upstreams 4242}}" },
        { label: "caddy.tls", value: "internal" },
    ],

    networksAdvanced: [
        { name: "caddy-web" },
    ],

    restart: "unless-stopped",
    mustRun: true,
}, {
    dependsOn: [image, dataVolume],
});

// ── Exports ────────────────────────────────────────────
export const containerName = container.name;
export const serviceUrl = `https://${domainName}`;
export const volumeData = dataVolume.name;
