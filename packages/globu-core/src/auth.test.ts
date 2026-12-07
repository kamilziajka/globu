import { afterEach, describe, expect, it } from "vitest";
import { gitAuthEnv, useGitHubToken } from "./auth.js";

const BASIC = `Authorization: Basic ${Buffer.from("x-access-token:secret").toString("base64")}`;

function header(base: string, value: string) {
  return { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: `http.${base}.extraheader`, GIT_CONFIG_VALUE_0: value };
}

describe("gitAuthEnv", () => {
  afterEach(() => useGitHubToken(null));

  it("falls back to a GitHub token for github.com only, below GLOBU_GIT_TOKEN and explicit credentials", () => {
    useGitHubToken("gh");
    const github = `Authorization: Basic ${Buffer.from("x-access-token:gh").toString("base64")}`;
    expect(gitAuthEnv("https://GitHub.com/acme/notes.git")).toEqual(header("https://GitHub.com/", github));
    expect(gitAuthEnv("git@github.com:acme/notes.git").GIT_CONFIG_VALUE_0).toBe(github);
    expect(gitAuthEnv("https://gitlab.com/acme/notes.git")).toEqual({});
    expect(gitAuthEnv("https://github.com/acme/notes.git", { token: "secret" }).GIT_CONFIG_VALUE_0).toBe(BASIC);
    process.env.GLOBU_GIT_TOKEN = "secret";
    expect(gitAuthEnv("https://github.com/acme/notes.git").GIT_CONFIG_VALUE_0).toBe(BASIC);
  });

  it("does nothing without a token", () => {
    expect(gitAuthEnv("git@github.com:acme/notes.git")).toEqual({});
  });

  it("passes a basic auth header scoped to the host of an http URL through the environment", () => {
    process.env.GLOBU_GIT_TOKEN = "secret";
    expect(gitAuthEnv("https://github.com/acme/notes.git")).toEqual(header("https://github.com/", BASIC));
    expect(gitAuthEnv("http://127.0.0.1:8080/notes.git")).toEqual(header("http://127.0.0.1:8080/", BASIC));
  });

  it("rewrites ssh URLs to https for the same host", () => {
    process.env.GLOBU_GIT_TOKEN = "secret";
    expect(gitAuthEnv("git@github.com:acme/notes.git")).toEqual({
      ...header("https://github.com/", BASIC),
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_1: "url.https://github.com/.insteadOf",
      GIT_CONFIG_VALUE_1: "git@github.com:"
    });
    expect(gitAuthEnv("ssh://git@gitlab.example.com:2222/team/notes.git")).toEqual({
      ...header("https://gitlab.example.com/", BASIC),
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_1: "url.https://gitlab.example.com/.insteadOf",
      GIT_CONFIG_VALUE_1: "ssh://git@gitlab.example.com:2222/"
    });
  });

  it("adds its entries after the GIT_CONFIG entries the environment already has", () => {
    process.env.GLOBU_GIT_TOKEN = "secret";
    const given = {
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "safe.directory",
      GIT_CONFIG_VALUE_0: "/srv/notes"
    };
    expect(gitAuthEnv("git@github.com:acme/notes.git", undefined, given)).toEqual({
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_1: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_1: BASIC,
      GIT_CONFIG_KEY_2: "url.https://github.com/.insteadOf",
      GIT_CONFIG_VALUE_2: "git@github.com:"
    });
  });

  it("honours the user name override and leaves other sources alone", () => {
    process.env.GLOBU_GIT_TOKEN = "secret";
    process.env.GLOBU_GIT_USER = "oauth2";
    expect(gitAuthEnv("https://gitlab.com/team/notes.git").GIT_CONFIG_VALUE_0).toContain(
      Buffer.from("oauth2:secret").toString("base64")
    );
    expect(gitAuthEnv("file:///tmp/notes")).toEqual({});
    expect(gitAuthEnv("git://example.com/notes.git")).toEqual({});
    expect(gitAuthEnv(null)).toEqual({});
  });
});
