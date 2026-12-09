import { assertEquals } from "@std/assert";
import BloomParseServer, {
  Book,
  ParseACL,
  User,
} from "../_shared/BloomParseServer.ts";
import { getS3UrlFromPrefix } from "../_shared/s3.ts";
import { Environment } from "../_shared/utils.ts";
import { longRunningUploadFinish } from "../books/uploadFinish.ts";

// Runs upload-finish with the Parse server's network calls replaced, and checks the book record
// it writes and the session it writes it with.

const env = Environment.UNITTEST;
const bookId = "book1";

const aclFor = (uploader: string): ParseACL => ({
  "*": { read: true },
  "role:moderator": { write: true },
  [uploader]: { write: true },
});
const lockedOutACL: ParseACL = {
  "*": { read: true },
  "role:moderator": { write: true },
};
const userWithId = (objectId: string): User => ({
  objectId,
  email: `${objectId}@example.com`,
  username: `${objectId}@example.com`,
  sessionToken: `${objectId}-session`,
});

// The book's stored uploader is always "uploader"; the user is either that uploader or an editor.
async function finishUpload(
  user: User,
  storedACL: ParseACL,
  becomeUploader: boolean
) {
  const prototype = BloomParseServer.prototype as any;
  const replaced: [any, string, unknown][] = [];
  const replace = (target: any, name: string, value: unknown) => {
    replaced.push([target, name, target[name]]);
    target[name] = value;
  };
  const writes: { record: any; sessionToken: string }[] = [];
  replace(prototype, "getBookByDatabaseId", () =>
    Promise.resolve({
      objectId: bookId,
      uploader: { objectId: "uploader" },
      ACL: storedACL,
    } as unknown as Book)
  );
  replace(prototype, "isModerator", () => Promise.resolve(false));
  replace(BloomParseServer, "isUploaderOrCollectionEditor", () =>
    Promise.resolve(true)
  );
  replace(prototype, "loginAsApiSuperUser", () =>
    Promise.resolve("super-user-session")
  );
  replace(
    prototype,
    "modifyBookRecord",
    (_id: string, record: any, sessionToken: string) => {
      writes.push({ record, sessionToken });
      return Promise.resolve();
    }
  );
  try {
    const result = await longRunningUploadFinish({
      bookRecord: {
        baseUrl: getS3UrlFromPrefix(bookId, env) + "/title/",
        updateSource: "test",
      },
      userInfo: user,
      env,
      bookId,
      becomeUploader,
    });
    assertEquals(result, {});
    assertEquals(writes.length, 1);
    return writes[0];
  } finally {
    for (const [target, name, original] of replaced.reverse()) {
      target[name] = original;
    }
  }
}

Deno.test("upload-finish - keeps the write access of an uploader who re-uploads as uploader", async () => {
  const { record, sessionToken } = await finishUpload(
    userWithId("uploader"),
    aclFor("uploader"),
    true
  );
  assertEquals(record.ACL, aclFor("uploader"));
  assertEquals(record.uploader.objectId, "uploader");
  assertEquals(sessionToken, "uploader-session");
});

for (const becomeUploader of [true, false]) {
  Deno.test(`upload-finish - gives write access back to an uploader who has lost it, writing as the super user (becomeUploader ${becomeUploader})`, async () => {
    const { record, sessionToken } = await finishUpload(
      userWithId("uploader"),
      lockedOutACL,
      becomeUploader
    );
    assertEquals(record.ACL, aclFor("uploader"));
    assertEquals(sessionToken, "super-user-session");
  });
}

Deno.test("upload-finish - moves the uploader and its write access to a collection editor who becomes uploader", async () => {
  const { record, sessionToken } = await finishUpload(
    userWithId("editor"),
    aclFor("uploader"),
    true
  );
  assertEquals(record.uploader.objectId, "editor");
  assertEquals(record.ACL, aclFor("editor"));
  assertEquals(sessionToken, "super-user-session");
});

Deno.test("upload-finish - leaves the uploader and its write access alone when a collection editor uploads without becoming uploader", async () => {
  const { record, sessionToken } = await finishUpload(
    userWithId("editor"),
    aclFor("uploader"),
    false
  );
  assertEquals(record.uploader, undefined);
  assertEquals(record.ACL, aclFor("uploader"));
  assertEquals(sessionToken, "super-user-session");
});
