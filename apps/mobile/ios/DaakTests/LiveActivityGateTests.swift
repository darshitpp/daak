import XCTest

/// The fake ActivityKit. It records each call, so a test runs with no
/// ActivityKit request and no widget extension.
@available(iOS 16.2, *)
private final class FakeStarter: ActivityStarter {
  typealias State = DaakTransferAttributes.ContentState

  var endAllCount = 0
  var requests: [(DaakTransferAttributes.Direction, State)] = []
  var updates: [State] = []
  var ends: [State] = []
  var failRequest = false
  struct NoExtension: Error {}

  func endAll() { endAllCount += 1 }

  func request(direction: DaakTransferAttributes.Direction, state: State) throws {
    if failRequest { throw NoExtension() }
    requests.append((direction, state))
  }

  func update(_ state: State) { updates.append(state) }

  func end(_ state: State) { ends.append(state) }
}

@available(iOS 16.2, *)
final class LiveActivityGateTests: XCTestCase {
  private var clock: TimeInterval = 1_000
  private var starter: FakeStarter!

  override func setUp() {
    super.setUp()
    clock = 1_000
    starter = FakeStarter()
  }

  private func gate(enabled: Bool = true) -> LiveActivityGate {
    LiveActivityGate(starter: starter, areActivitiesEnabled: { enabled }, now: { [unowned self] in self.clock })
  }

  // "start is a no-op when activities are disabled"
  func test_start_is_a_no_op_when_activities_are_disabled() {
    let g = gate(enabled: false)
    g.start(title: "Sending")
    g.update(transferId: "t1", bytesDone: 10, bytesTotal: 100)
    g.end()
    XCTAssertEqual(starter.requests.count, 0)
    XCTAssertEqual(starter.endAllCount, 0)
    XCTAssertEqual(starter.updates.count, 0)
    XCTAssertEqual(starter.ends.count, 0)
  }

  // "update is throttled to once a second"
  func test_update_is_throttled_to_once_a_second() {
    let g = gate()
    g.start(title: "Receiving")
    g.update(transferId: "t1", bytesDone: 10, bytesTotal: 100)
    clock += 0.5
    g.update(transferId: "t1", bytesDone: 20, bytesTotal: 100)
    clock += 0.4
    g.update(transferId: "t1", bytesDone: 30, bytesTotal: 100)
    XCTAssertEqual(starter.updates.map(\.percent), [10])
    clock += 0.1
    g.update(transferId: "t1", bytesDone: 40, bytesTotal: 100)
    XCTAssertEqual(starter.updates.map(\.percent), [10, 40])
    XCTAssertEqual(starter.updates.last?.receiving, true)
    XCTAssertEqual(starter.updates.last?.sending, false)
  }

  // "end ends the activity and a second end is a no-op"
  func test_end_ends_the_activity_and_a_second_end_is_a_no_op() {
    let g = gate()
    g.start(title: "Sending")
    g.update(transferId: "t1", bytesDone: 50, bytesTotal: 100)
    g.end()
    XCTAssertEqual(starter.ends.count, 1)
    XCTAssertEqual(starter.ends.first?.percent, 50)
    g.end()
    XCTAssertEqual(starter.ends.count, 1)
    // After the end, an update does nothing.
    clock += 5
    g.update(transferId: "t1", bytesDone: 60, bytesTotal: 100)
    XCTAssertEqual(starter.updates.count, 1)
  }

  // "at most one activity at a time"
  func test_at_most_one_activity_at_a_time() {
    let g = gate()
    g.start(title: "Sending")
    g.start(title: "Sending and receiving")
    XCTAssertEqual(starter.requests.count, 1)
    // A stale activity from an earlier launch ends before the request.
    XCTAssertEqual(starter.endAllCount, 1)
    // The second start changes the title of the same activity.
    XCTAssertEqual(starter.updates.last?.title, "Sending and receiving")
    XCTAssertEqual(starter.updates.last?.sending, true)
    XCTAssertEqual(starter.updates.last?.receiving, true)
    g.end()
    g.start(title: "Receiving")
    XCTAssertEqual(starter.requests.count, 2)
    XCTAssertEqual(starter.requests.last?.0, .receiving)
  }

  // "names are never passed to the activity"
  func test_names_are_never_passed_to_the_activity() {
    let g = gate()
    g.start(title: "Sending")
    g.update(transferId: "t1", bytesDone: 1, bytesTotal: 4)
    clock += 1
    g.update(transferId: "t2", bytesDone: 1, bytesTotal: 4)
    guard let state = starter.updates.last else { return XCTFail("no update reached the activity") }
    // The content state has exactly these fields, and none is a name.
    XCTAssertEqual(Mirror(reflecting: state).children.map(\.label),
                   ["percent", "transferCount", "itemCount", "sending", "receiving", "title"])
    XCTAssertEqual(Mirror(reflecting: DaakTransferAttributes(direction: .sending)).children.map(\.label),
                   ["direction"])
    XCTAssertEqual(state.title, "Sending")
    XCTAssertEqual(state.transferCount, 2)
    XCTAssertEqual(state.percent, 25)
    // The transfer id is not a name either. It does not reach the state.
    XCTAssertFalse(String(describing: state).contains("t1"))
  }

  // In a build with no widget extension, the request throws. The gate stays
  // off and does not crash.
  func test_a_failed_request_leaves_the_gate_off() {
    starter.failRequest = true
    let g = gate()
    g.start(title: "Sending")
    g.update(transferId: "t1", bytesDone: 1, bytesTotal: 2)
    g.end()
    XCTAssertEqual(starter.updates.count, 0)
    XCTAssertEqual(starter.ends.count, 0)
  }
  // "the state sums the item counts of all active transfers"
  // 3 and 5 give 8. When the transfer with 3 files finishes, the count is 5.
  // The bytes of the finished transfer stay, so the percent does not change.
  func test_the_state_sums_the_item_counts_of_all_active_transfers() {
    let g = gate()
    g.start(title: "Sending and receiving")
    g.update(transferId: "A", bytesDone: 10, bytesTotal: 10, itemCount: 3)
    clock += 1
    g.update(transferId: "B", bytesDone: 0, bytesTotal: 10, itemCount: 5)
    XCTAssertEqual(starter.updates.last?.itemCount, 8)
    XCTAssertEqual(starter.updates.last?.percent, 50)
    let before = starter.updates.count
    g.finish(transferId: "A")
    XCTAssertEqual(starter.updates.count, before + 1)
    XCTAssertEqual(starter.updates.last?.itemCount, 5)
    XCTAssertEqual(starter.updates.last?.percent, 50)
    XCTAssertEqual(starter.updates.last?.transferCount, 2)
  }

  // "finish is safe for an unknown id and a second finish changes nothing"
  func test_finish_of_an_unknown_id_or_a_second_finish_changes_nothing() {
    let g = gate()
    g.finish(transferId: "A")
    XCTAssertEqual(starter.updates.count, 0)
    g.start(title: "Sending")
    g.update(transferId: "A", bytesDone: 1, bytesTotal: 10, itemCount: 3)
    clock += 1
    g.update(transferId: "B", bytesDone: 1, bytesTotal: 10, itemCount: 5)
    g.finish(transferId: "A")
    let after = starter.updates.count
    g.finish(transferId: "A")
    g.finish(transferId: "nobody")
    XCTAssertEqual(starter.updates.count, after)
    XCTAssertEqual(starter.updates.last?.itemCount, 5)
  }

  // A new activity after `end()` counts only its own transfers. A repeat
  // update of one transfer replaces its count and does not add to it.
  func test_a_new_activity_counts_only_its_own_transfers() {
    let g = gate()
    g.start(title: "Sending and receiving")
    g.update(transferId: "in", bytesDone: 1, bytesTotal: 10, itemCount: 3)
    clock += 1
    g.update(transferId: "out", bytesDone: 1, bytesTotal: 10, itemCount: 5)
    XCTAssertEqual(starter.updates.last?.itemCount, 8)
    XCTAssertEqual(starter.updates.last?.transferCount, 2)
    // A second update of the same transfer replaces its count. It does not add.
    clock += 1
    g.update(transferId: "in", bytesDone: 5, bytesTotal: 10, itemCount: 3)
    XCTAssertEqual(starter.updates.last?.itemCount, 8)
    // The activity ends. The next activity counts only its own transfers.
    g.end()
    XCTAssertEqual(starter.ends.last?.itemCount, 8)
    g.start(title: "Sending")
    clock += 1
    g.update(transferId: "out", bytesDone: 2, bytesTotal: 10, itemCount: 5)
    XCTAssertEqual(starter.updates.last?.itemCount, 5)
  }

  // "a feed without itemCount gives 0"
  func test_a_feed_without_itemCount_gives_0() {
    XCTAssertEqual(LiveActivityGate.itemCount(from: [:]), 0)
    XCTAssertEqual(LiveActivityGate.itemCount(from: ["itemCount": "x"]), 0)
    XCTAssertEqual(LiveActivityGate.itemCount(from: ["itemCount": -2]), 0)
    XCTAssertEqual(LiveActivityGate.itemCount(from: ["itemCount": 4]), 4)
    let g = gate()
    g.start(title: "Receiving")
    g.update(transferId: "t1", bytesDone: 1, bytesTotal: 2)
    XCTAssertEqual(starter.updates.last?.itemCount, 0)
    XCTAssertEqual(starter.updates.last?.transferCount, 1)
  }
}
