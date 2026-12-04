import { describe, expect, it } from "vitest";
import { invokeCmd } from "../tauri";

describe("SSH directory completion & folder update IPC contract", () => {
  it("auto-probes remote home and filters matching subdirectories", async () => {
    const homeRes = await invokeCmd("complete_ssh_directory", {
      serverId: "srv-gpu-1",
      pathInput: "",
    });
    expect(homeRes.serverId).toBe("srv-gpu-1");
    expect(homeRes.resolvedHome).toBe("/home/researcher");
    expect(homeRes.searchDir).toBe("/home/researcher");
    expect(homeRes.entries.length).toBeGreaterThan(0);

    const dataRes = await invokeCmd("complete_ssh_directory", {
      serverId: "srv-gpu-1",
      pathInput: "/data/projects/tr",
    });
    expect(dataRes.searchDir).toBe("/data/projects");
    expect(dataRes.prefix).toBe("tr");
    expect(dataRes.entries.some((e) => e.path === "/data/projects/trainer")).toBe(true);
  });

  it("supports updating folder alias, description, path and switching host while preserving valid chars", async () => {
    const created = await invokeCmd("add_folder", {
      input: {
        projectId: "proj-demo",
        alias: "tmp-edit-test",
        locationType: "local",
        sshServerId: null,
        path: "/tmp/edit-test/",
        description: "initial",
      },
    });
    expect(created.path).toBe("/tmp/edit-test");

    const updatedSsh = await invokeCmd("update_folder", {
      id: created.id,
      input: {
        alias: "tmp-edit-ssh",
        locationType: "ssh",
        sshServerId: "srv-gpu-1",
        path: "/data/projects/trainer /",
        description: "updated ssh folder",
      },
    });
    expect(updatedSsh.alias).toBe("tmp-edit-ssh");
    expect(updatedSsh.locationType).toBe("ssh");
    expect(updatedSsh.sshServerId).toBe("srv-gpu-1");
    expect(updatedSsh.path).toBe("/data/projects/trainer ");
    expect(updatedSsh.description).toBe("updated ssh folder");

    const switchedLocal = await invokeCmd("update_folder", {
      id: created.id,
      input: {
        locationType: "local",
        path: "/tmp/back-local\\",
      },
    });
    expect(switchedLocal.locationType).toBe("local");
    expect(switchedLocal.sshServerId).toBeNull();
    expect(switchedLocal.path).toBe("/tmp/back-local\\");

    await invokeCmd("remove_folder", { id: created.id });
  });
});
