// RemoteVnV test runs: which lines are tests, which files are testware, and the command line.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { inTestware, linesOf, listSetting, pickScript, runArgs, runProblem, shellWord, testAround, testOnLine, testsIn } from "../../shared/testrun.ts";

const P = ["test_", "manual_"];

const FILE = `import unittest
from externaltest.test_case_bases import PowerModuleTestCase


def helper(x):
    return x


class ResumeWaypoints(PowerModuleTestCase):
    """Waypoints after a power cycle."""

    def setUp(self):
        super().setUp()

    def test_PCMResumeLastWaypointPosition(self):
        """
        GIVEN a waypoint
        WHEN the module restarts
        """
        self.drive_to(3)

        def wait():
            return self.position()

        if wait() == 3:
            self.assertTrue(True)

    @unittest.skip("needs the jig")
    @slow
    def manual_CheckBrakeNoise(
        self,
        seconds=5,
    ):
        self.listen(seconds)

    async def test_async_one(self):
        pass

    def testing_is_not_a_test(self):
        pass

    def test_(self):
        pass


def test_module_level():
    assert helper(1) == 1
`;
const doc = linesOf(FILE);
const lineOf = (text: string) => FILE.split("\n").findIndex((l) => l.includes(text)) + 1;

describe("testrun: finding tests", () => {
  test("listSetting splits on commas, semicolons and spaces", () => {
    assert.deepEqual(listSetting("test_, manual_"), ["test_", "manual_"]);
    assert.deepEqual(listSetting(" a;b  c,, "), ["a", "b", "c"]);
    assert.deepEqual(listSetting(""), []);
  });

  test("testOnLine: only the def line of a function whose name has a prefix and something after it", () => {
    assert.deepEqual(testOnLine(doc, lineOf("def test_PCMResume"), P), { name: "test_PCMResumeLastWaypointPosition", cls: "ResumeWaypoints", line: lineOf("def test_PCMResume") });
    assert.equal(testOnLine(doc, lineOf("def manual_CheckBrakeNoise"), P)?.name, "manual_CheckBrakeNoise");
    assert.equal(testOnLine(doc, lineOf("async def test_async_one"), P)?.name, "test_async_one");
    assert.deepEqual(testOnLine(doc, lineOf("def test_module_level"), P), { name: "test_module_level", cls: null, line: lineOf("def test_module_level") });
    assert.equal(testOnLine(doc, lineOf("def setUp"), P), null);
    assert.equal(testOnLine(doc, lineOf("def testing_is_not_a_test"), P), null);
    assert.equal(testOnLine(doc, lineOf("def test_(self)"), P), null, "a bare prefix isn't a test");
    assert.equal(testOnLine(doc, lineOf("self.drive_to(3)"), P), null, "a line of the body isn't the def");
    assert.equal(testOnLine(doc, 0, P), null);
    assert.equal(testOnLine(doc, 9999, P), null);
    assert.equal(testOnLine(doc, lineOf("def test_PCMResume"), ["check_"]), null, "the prefixes are the setting's");
  });

  test("testAround: the def, its decorators, its body, and a helper nested in it", () => {
    const name = (needle: string) => testAround(doc, lineOf(needle), P)?.name ?? null;
    assert.equal(name("def test_PCMResume"), "test_PCMResumeLastWaypointPosition");
    assert.equal(name("GIVEN a waypoint"), "test_PCMResumeLastWaypointPosition");
    assert.equal(name("self.drive_to(3)"), "test_PCMResumeLastWaypointPosition");
    assert.equal(name("return self.position()"), "test_PCMResumeLastWaypointPosition", "inside a nested helper");
    assert.equal(name("self.assertTrue(True)"), "test_PCMResumeLastWaypointPosition", "inside an if");
    assert.equal(name('@unittest.skip("needs the jig")'), "manual_CheckBrakeNoise", "on the first decorator");
    assert.equal(name("@slow"), "manual_CheckBrakeNoise");
    assert.equal(name("seconds=5,"), "manual_CheckBrakeNoise", "in a signature over several lines");
    assert.equal(name("self.listen(seconds)"), "manual_CheckBrakeNoise", "the body under a signature over several lines");
    assert.equal(name("assert helper(1) == 1"), "test_module_level");
    assert.equal(name("super().setUp()"), null, "in a method that isn't a test");
    assert.equal(name('"""Waypoints after a power cycle."""'), null, "in the class body");
    assert.equal(name("return x"), null, "in a plain function");
    assert.equal(name("import unittest"), null);
    // A blank line inside a test belongs to it.
    assert.equal(testAround(doc, lineOf("self.drive_to(3)") + 1, P)?.name, "test_PCMResumeLastWaypointPosition");
  });

  test("testsIn lists every test in order, with its class", () => {
    assert.deepEqual(
      testsIn(FILE, P).map((t) => `${t.cls ?? "-"}.${t.name}`),
      ["ResumeWaypoints.test_PCMResumeLastWaypointPosition", "ResumeWaypoints.manual_CheckBrakeNoise", "ResumeWaypoints.test_async_one", "-.test_module_level"],
    );
    assert.deepEqual(testsIn("\tdef test_tabs(self):\r\n\t\tpass\r\n", P).map((t) => t.name), ["test_tabs"], "tabs and CRLF");
  });
});

describe("testrun: testware files", () => {
  test("a Python file with one of the folder names on its path", () => {
    const repos = ["pyIntegrationTestFramework"];
    assert.equal(inTestware("/home/b/linx/lib/platform/pyIntegrationTestFramework/tests/pm/test_pcm.py", repos), true);
    assert.equal(inTestware("C:\\code\\linx\\lib\\platform\\PYINTEGRATIONTESTFRAMEWORK\\tests\\test_pcm.py", repos), true, "Windows separators, any case");
    assert.equal(inTestware("Work/pyIntegrationTestFramework/a.py", repos), true, "a path in the notes folder");
    assert.equal(inTestware("/home/b/linx/lib/platform/pyIntegrationTestFramework/README.md", repos), false, "not Python");
    assert.equal(inTestware("/home/b/other/tests/test_x.py", repos), false);
    assert.equal(inTestware("/home/b/pyIntegrationTestFramework.py", repos), false, "the file's own name doesn't count");
    assert.equal(inTestware("/home/b/other/tests/test_x.py", ["other", "pyIntegrationTestFramework"]), true);
    assert.equal(inTestware("/home/b/other/tests/test_x.py", []), false);
  });
});

describe("testrun: the command line", () => {
  test("plain words stay as they are; anything else is quoted", () => {
    assert.equal(shellWord("REMAL"), "REMAL");
    assert.equal(shellWord("PMAL_DEBUG"), "PMAL_DEBUG");
    assert.equal(shellWord("./lib/x/RemoteVnV.sh"), "./lib/x/RemoteVnV.sh");
    assert.equal(shellWord("my tests/RemoteVnV.sh"), "'my tests/RemoteVnV.sh'");
    assert.equal(shellWord("a'b"), `'a'\\''b'`);
    assert.equal(shellWord("x; rm -rf ~"), "'x; rm -rf ~'");
    assert.equal(shellWord("$(id)"), "'$(id)'");
  });

  test("runArgs: product, test, then the flags as typed", () => {
    assert.equal(runArgs({ product: "REMAL", test: "test_PCMResumeLastWaypointPosition", flags: "-l -i0" }), "REMAL test_PCMResumeLastWaypointPosition -l -i0");
    assert.equal(runArgs({ product: " REMAL ", test: " test_X ", flags: "" }), "REMAL test_X");
    assert.equal(runArgs({ product: "REMAL", test: "test_X", flags: '-l | grep -v "SOCKETCAN"' }), 'REMAL test_X -l | grep -v "SOCKETCAN"', "a pipe in the flags is the owner's own");
    assert.equal(runArgs({ product: "RE MAL", test: "test_X[1]", flags: "" }), "'RE MAL' 'test_X[1]'");
  });

  test("runProblem: a product and a test are needed, each on one line", () => {
    assert.equal(runProblem({ product: "REMAL", test: "test_X", flags: "-l" }), null);
    assert.match(runProblem({ product: " ", test: "test_X", flags: "" }) ?? "", /product/);
    assert.match(runProblem({ product: "REMAL", test: "", flags: "" }) ?? "", /test/);
    assert.match(runProblem({ product: "REMAL", test: "test_X", flags: "-l\nrm x" }) ?? "", /one line/);
    assert.match(runProblem({ product: "R".repeat(300), test: "test_X", flags: "" }) ?? "", /too long/);
  });

  test("pickScript: by name anywhere, or by the end of a path; the shortest path wins", () => {
    const files = ["README.md", "lib/platform/pyIntegrationTestFramework/tools/remoteVnV.sh", "lib/platform/pyIntegrationTestFramework/tools/old/RemoteVnV.sh", "docs/NotRemoteVnV.sh"];
    assert.equal(pickScript(files, ""), "lib/platform/pyIntegrationTestFramework/tools/remoteVnV.sh", "any letter case, the nearest to the top");
    assert.equal(pickScript(files, "pyIntegrationTestFramework/tools/old/RemoteVnV.sh"), "lib/platform/pyIntegrationTestFramework/tools/old/RemoteVnV.sh");
    assert.equal(pickScript(files, "tools\\old\\RemoteVnV.sh"), "lib/platform/pyIntegrationTestFramework/tools/old/RemoteVnV.sh", "either separator");
    assert.equal(pickScript(files, "./old/RemoteVnV.sh"), "lib/platform/pyIntegrationTestFramework/tools/old/RemoteVnV.sh");
    assert.equal(pickScript(files, "elsewhere/RemoteVnV.sh"), null);
    assert.equal(pickScript(["RemoteVnV.sh"], ""), "RemoteVnV.sh", "at the top");
    assert.equal(pickScript([], ""), null);
  });
});
