import Foundation

/// Result of one part upload, delivered to JS as an event or persisted until JS drains it.
struct PartResult {
  let jobId: String
  let partNumber: Int
  let ok: Bool
  var etag: String? = nil
  var kind: String? = nil
  var status: Int? = nil
  var message: String? = nil

  var dictionary: [String: Any] {
    var d: [String: Any] = ["jobId": jobId, "partNumber": partNumber, "ok": ok]
    if let etag { d["etag"] = etag }
    if !ok {
      var error: [String: Any] = ["kind": kind ?? "http", "message": message ?? ""]
      if let status { error["status"] = status }
      d["error"] = error
    }
    return d
  }
}

/// Persists results while no JS listener is attached (app relaunched in the background, or JS not running).
enum ResultStore {
  private static let key = "filesync.uploadResults"
  private static let lock = NSLock()

  static func append(_ result: PartResult) {
    lock.lock(); defer { lock.unlock() }
    var all = UserDefaults.standard.array(forKey: key) as? [[String: Any]] ?? []
    all.append(result.dictionary)
    UserDefaults.standard.set(all, forKey: key)
  }

  static func drain() -> [[String: Any]] {
    lock.lock(); defer { lock.unlock() }
    let all = UserDefaults.standard.array(forKey: key) as? [[String: Any]] ?? []
    UserDefaults.standard.removeObject(forKey: key)
    return all
  }

  static func removeJob(_ jobId: String) {
    lock.lock(); defer { lock.unlock() }
    let all = UserDefaults.standard.array(forKey: key) as? [[String: Any]] ?? []
    UserDefaults.standard.set(all.filter { ($0["jobId"] as? String) != jobId }, forKey: key)
  }
}

/// Native transfer executor for iOS (design spec 13.1): each multipart part is a file-backed upload task in a
/// background URLSession, so transfers continue while the app is suspended or terminated by the system.
/// (iOS cancels them if the user force-quits the app; they are resumed from ListParts on the next launch.)
final class UploadSession: NSObject, URLSessionDataDelegate, URLSessionDownloadDelegate {
  static let shared = UploadSession()
  static let identifier = "com.danielkpl2.filesync.part-uploads"

  /// Set by the module while JS observes events.
  var listener: ((PartResult) -> Void)?
  /// Download events (name, body) while JS observes; the app's file scan is the durable record of finished downloads.
  var downloadListener: ((String, [String: Any]) -> Void)?
  /// Download tasks whose file was moved into place in didFinishDownloadingTo, by task identifier.
  private var finishedDownloads: [Int: Int64] = [:]
  private var downloadErrors: [Int: (String, Int?)] = [:]
  /// Completion handler from `application(_:handleEventsForBackgroundURLSession:completionHandler:)`.
  var backgroundCompletionHandler: (() -> Void)?

  private let partsDirectory: URL = {
    let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("filesync-parts", isDirectory: true)
    try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }()

  lazy var session: URLSession = {
    let config = URLSessionConfiguration.background(withIdentifier: UploadSession.identifier)
    config.sessionSendsLaunchEvents = true
    config.isDiscretionary = false
    config.allowsCellularAccess = true // narrowed per request for Wi-Fi only
    config.httpMaximumConnectionsPerHost = 3 // don't saturate the uplink (same as the Android lanes)
    return URLSession(configuration: config, delegate: self, delegateQueue: nil)
  }()

  /// Touching the session reconnects to tasks that continued while the app was not running.
  func reconnect() {
    _ = session
  }

  func enqueue(jobId: String, partNumber: Int, url: String, fileUri: String, offset: UInt64, length: Int, allowCellular: Bool) throws -> String {
    guard let destination = URL(string: url), let source = URL(string: fileUri) else {
      throw NSError(domain: "BackgroundUploader", code: 1, userInfo: [NSLocalizedDescriptionKey: "Invalid URL"])
    }
    cancel(where: { $0 == (jobId, partNumber) })

    // Background sessions can only upload from files, so copy this part's byte range into its own file.
    let partFile = partsDirectory.appendingPathComponent("\(jobId)-\(partNumber).part")
    try writePart(from: source, offset: offset, length: length, to: partFile)

    var request = URLRequest(url: destination)
    request.httpMethod = "PUT"
    request.allowsCellularAccess = allowCellular
    request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
    let task = session.uploadTask(with: request, fromFile: partFile)
    task.taskDescription = "\(jobId)|\(partNumber)"
    task.resume()
    return String(task.taskIdentifier)
  }

  func cancelJob(_ jobId: String) {
    cancel(where: { $0.0 == jobId })
    ResultStore.removeJob(jobId)
    setCompletion(jobId: jobId, url: nil, token: nil)
  }

  // MARK: - Completion when the last part finishes

  private static let completionKey = "filesync.jobCompletion"

  /// Job-scoped completion URL + token, persisted so a relaunch in the background can still complete the job.
  func setCompletion(jobId: String, url: String?, token: String?) {
    var all = UserDefaults.standard.dictionary(forKey: Self.completionKey) as? [String: [String: String]] ?? [:]
    if let url, let token { all[jobId] = ["url": url, "token": token] } else { all.removeValue(forKey: jobId) }
    UserDefaults.standard.set(all, forKey: Self.completionKey)
  }

  /// Asks the backend to complete the upload once no other part of the job is pending. Best effort: the backend
  /// verifies S3, and the app or background task completes as a fallback.
  private func completeIfLastPart(jobId: String, finished: URLSessionTask) {
    guard let info = (UserDefaults.standard.dictionary(forKey: Self.completionKey) as? [String: [String: String]])?[jobId],
          let urlString = info["url"], let token = info["token"], let url = URL(string: urlString) else { return }
    let othersPending = allTasks().contains { task in
      task.taskIdentifier != finished.taskIdentifier && parse(task)?.0 == jobId && (task.state == .running || task.state == .suspended)
    }
    if othersPending { return }
    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue(token, forHTTPHeaderField: "X-Completion-Token")
    URLSession.shared.dataTask(with: request) { _, response, _ in
      if let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) {
        self.setCompletion(jobId: jobId, url: nil, token: nil)
      }
    }.resume()
  }

  func tasks() -> [[String: Any]] {
    allTasks().compactMap { task -> [String: Any]? in
      guard let (jobId, part) = parse(task), task.state == .running || task.state == .suspended else { return nil }
      return [
        "taskId": String(task.taskIdentifier),
        "jobId": jobId,
        "partNumber": part,
        "state": task.countOfBytesSent > 0 ? "running" : "queued",
        "bytesSent": task.countOfBytesSent,
      ]
    }
  }

  // MARK: - Downloads (design spec 20.0, phase 2c)

  private func parseDownload(_ task: URLSessionTask) -> (fileId: String, dest: URL)? {
    guard let parts = task.taskDescription?.split(separator: "|", maxSplits: 2), parts.count == 3, parts[0] == "dl",
          let dest = URL(string: String(parts[2])) else { return nil }
    return (String(parts[1]), dest)
  }

  /// Queues a background download. An existing download for the file is kept unless `replace`.
  func enqueueDownload(fileId: String, url: String, destUri: String, allowCellular: Bool, replace: Bool) throws {
    guard let source = URL(string: url), URL(string: destUri) != nil else {
      throw NSError(domain: "BackgroundUploader", code: 3, userInfo: [NSLocalizedDescriptionKey: "Invalid URL"])
    }
    let existing = allTasks().filter { parseDownload($0)?.fileId == fileId && ($0.state == .running || $0.state == .suspended) }
    if !existing.isEmpty && !replace { return }
    existing.forEach { $0.cancel() }
    var request = URLRequest(url: source)
    request.allowsCellularAccess = allowCellular
    let task = session.downloadTask(with: request)
    task.taskDescription = "dl|\(fileId)|\(destUri)"
    task.resume()
  }

  func cancelDownload(_ fileId: String) {
    allTasks().filter { parseDownload($0)?.fileId == fileId }.forEach { $0.cancel() }
  }

  func downloads() -> [[String: Any]] {
    allTasks().compactMap { task -> [String: Any]? in
      guard let d = parseDownload(task), task.state == .running || task.state == .suspended else { return nil }
      return ["fileId": d.fileId, "state": task.countOfBytesReceived > 0 ? "running" : "queued", "bytesWritten": task.countOfBytesReceived]
    }
  }

  /// iOS deletes `location` when this returns, so the file must be moved into place here.
  func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
    guard let d = parseDownload(downloadTask) else { return }
    let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
    guard (200..<300).contains(status) else {
      downloadErrors[downloadTask.taskIdentifier] = (status == 403 ? "url-rejected" : "http", status)
      return
    }
    do {
      let fm = FileManager.default
      try fm.createDirectory(at: d.dest.deletingLastPathComponent(), withIntermediateDirectories: true)
      if fm.fileExists(atPath: d.dest.path) { try fm.removeItem(at: d.dest) }
      try fm.moveItem(at: location, to: d.dest)
      let size = ((try? fm.attributesOfItem(atPath: d.dest.path))?[.size] as? NSNumber)?.int64Value ?? 0
      finishedDownloads[downloadTask.taskIdentifier] = size
    } catch {
      downloadErrors[downloadTask.taskIdentifier] = ("file", nil)
    }
  }

  private func completeDownload(_ task: URLSessionTask, _ d: (fileId: String, dest: URL), _ error: Error?) {
    defer {
      finishedDownloads.removeValue(forKey: task.taskIdentifier)
      downloadErrors.removeValue(forKey: task.taskIdentifier)
    }
    if let error = error as NSError? {
      if error.code == NSURLErrorCancelled { return }
      downloadListener?("onDownloadFailed", ["fileId": d.fileId, "error": ["kind": "network", "message": error.localizedDescription]])
    } else if let size = finishedDownloads[task.taskIdentifier] {
      downloadListener?("onDownloadCompleted", ["fileId": d.fileId, "sizeBytes": size])
    } else {
      let (kind, status) = downloadErrors[task.taskIdentifier] ?? ("http", nil)
      var err: [String: Any] = ["kind": kind, "message": status.map { "S3 returned HTTP \($0)" } ?? "Could not save the file"]
      if let status { err["status"] = status }
      downloadListener?("onDownloadFailed", ["fileId": d.fileId, "error": err])
    }
  }

  // MARK: - URLSession delegate

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if let d = parseDownload(task) { return completeDownload(task, d, error) }
    guard let (jobId, part) = parse(task) else { return }
    try? FileManager.default.removeItem(at: partsDirectory.appendingPathComponent("\(jobId)-\(part).part"))

    if let error = error as NSError? {
      if error.code == NSURLErrorCancelled { return }
      deliver(PartResult(jobId: jobId, partNumber: part, ok: false, kind: "network", message: error.localizedDescription))
      return
    }
    let response = task.response as? HTTPURLResponse
    let status = response?.statusCode ?? 0
    switch status {
    case 200..<300:
      deliver(PartResult(jobId: jobId, partNumber: part, ok: true, etag: response?.value(forHTTPHeaderField: "ETag")))
      completeIfLastPart(jobId: jobId, finished: task)
    case 403:
      deliver(PartResult(jobId: jobId, partNumber: part, ok: false, kind: "url-rejected", status: status, message: "S3 rejected the presigned URL (expired?)"))
    default:
      deliver(PartResult(jobId: jobId, partNumber: part, ok: false, kind: "http", status: status, message: "S3 returned HTTP \(status)"))
    }
  }

  func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
    DispatchQueue.main.async {
      self.backgroundCompletionHandler?()
      self.backgroundCompletionHandler = nil
    }
  }

  // MARK: - Helpers

  private func deliver(_ result: PartResult) {
    if let listener { listener(result) } else { ResultStore.append(result) }
  }

  private func parse(_ task: URLSessionTask) -> (String, Int)? {
    guard let parts = task.taskDescription?.split(separator: "|"), parts.count == 2, let n = Int(parts[1]) else { return nil }
    return (String(parts[0]), n)
  }

  private func allTasks() -> [URLSessionTask] {
    let semaphore = DispatchSemaphore(value: 0)
    var result: [URLSessionTask] = []
    session.getAllTasks { tasks in
      result = tasks
      semaphore.signal()
    }
    semaphore.wait()
    return result
  }

  private func cancel(where matches: ((String, Int)) -> Bool) {
    for task in allTasks() {
      if let key = parse(task), matches(key) { task.cancel() }
    }
  }

  private func writePart(from source: URL, offset: UInt64, length: Int, to destination: URL) throws {
    let input = try FileHandle(forReadingFrom: source)
    defer { try? input.close() }
    try input.seek(toOffset: offset)
    FileManager.default.createFile(atPath: destination.path, contents: nil)
    let output = try FileHandle(forWritingTo: destination)
    defer { try? output.close() }
    var remaining = length
    while remaining > 0 {
      let chunk = try input.read(upToCount: min(remaining, 1024 * 1024)) ?? Data()
      if chunk.isEmpty {
        throw NSError(domain: "BackgroundUploader", code: 2, userInfo: [NSLocalizedDescriptionKey: "File is shorter than expected (changed or truncated)"])
      }
      try output.write(contentsOf: chunk)
      remaining -= chunk.count
    }
  }
}
