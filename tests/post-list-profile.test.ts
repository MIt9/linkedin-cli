import { expect, test } from "bun:test";
import { prepare } from "../src/validate";

test("post list --profile accepts only profile URLs and not the reactions feed", () => {
  const profile = "https://www.linkedin.com/in/some-slug/";
  expect(prepare("listMyPosts", { profile, feed: "all" }).profile).toBe(profile);
  expect(() => prepare("listMyPosts", { profile: "https://evil.example/in/x/" })).toThrow();
  expect(() => prepare("listMyPosts", { profile, feed: "reactions" })).toThrow();
});
