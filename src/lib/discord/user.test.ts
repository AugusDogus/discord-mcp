import { expect, test } from "bun:test";
import { DiscordUser } from "./user";

const tokenFor = (userId: string) => `${Buffer.from(userId).toString("base64url")}.GzAbCd.not-a-real-signature`;

test("a user token names its account's user ID in its first part, so login needs no request to learn it", () => {
  expect(DiscordUser.fromToken(tokenFor("123456789012345678"))).toEqual({
    id: "123456789012345678",
    username: "123456789012345678",
    globalName: null,
    discriminator: "0",
    avatar: null,
  });
  expect(DiscordUser.fromToken(`${Buffer.from("123456789012345678").toString("base64")}.x.y`)?.id).toBe("123456789012345678");
  for (const token of ["", "not-a-token", `${Buffer.from("abc").toString("base64url")}.x.y`, `${Buffer.from("1".repeat(25)).toString("base64url")}.x.y`])
    expect(DiscordUser.fromToken(token)).toBeNull();
});
