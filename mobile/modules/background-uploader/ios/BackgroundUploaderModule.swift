import ExpoModulesCore

struct PartInput: Record {
  @Field var jobId: String = ""
  @Field var partNumber: Int = 0
  @Field var url: String = ""
  @Field var fileUri: String = ""
  @Field var offset: Double = 0
  @Field var length: Double = 0
  @Field var allowCellular: Bool = true
  @Field var completion: CompletionInput? = nil
}

struct DownloadInput: Record {
  @Field var fileId: String = ""
  @Field var url: String = ""
  @Field var destUri: String = ""
  @Field var expectedSize: Double = -1
  @Field var allowCellular: Bool = true
}

struct CompletionInput: Record {
  @Field var url: String = ""
  @Field var token: String = ""
}

public class BackgroundUploaderModule: Module {
  public func definition() -> ModuleDefinition {
    Name("BackgroundUploader")
    Events("onPartCompleted", "onPartFailed", "onDownloadCompleted", "onDownloadFailed")

    OnCreate {
      UploadSession.shared.reconnect()
    }

    OnStartObserving {
      UploadSession.shared.listener = { [weak self] result in
        self?.sendEvent(result.ok ? "onPartCompleted" : "onPartFailed", result.dictionary)
      }
      UploadSession.shared.downloadListener = { [weak self] event, body in self?.sendEvent(event, body) }
    }

    OnStopObserving {
      UploadSession.shared.listener = nil
      UploadSession.shared.downloadListener = nil
    }

    AsyncFunction("enqueueDownload") { (d: DownloadInput, replace: Bool) throws -> String in
      try UploadSession.shared.enqueueDownload(fileId: d.fileId, url: d.url, destUri: d.destUri, allowCellular: d.allowCellular, replace: replace)
      return d.fileId
    }

    AsyncFunction("cancelDownload") { (fileId: String) in
      UploadSession.shared.cancelDownload(fileId)
    }

    AsyncFunction("getDownloads") { () -> [[String: Any]] in
      UploadSession.shared.downloads()
    }

    Constant("executorName") { "URLSession" }

    AsyncFunction("enqueuePart") { (part: PartInput) throws -> String in
      do {
        if let completion = part.completion {
          UploadSession.shared.setCompletion(jobId: part.jobId, url: completion.url, token: completion.token)
        }
        return try UploadSession.shared.enqueue(
          jobId: part.jobId,
          partNumber: part.partNumber,
          url: part.url,
          fileUri: part.fileUri,
          offset: UInt64(part.offset),
          length: Int(part.length),
          allowCellular: part.allowCellular
        )
      } catch {
        // Unreadable source file: report like the other executors, as a "file" failure.
        UploadSession.shared.listener?(PartResult(jobId: part.jobId, partNumber: part.partNumber, ok: false, kind: "file", message: error.localizedDescription))
        return ""
      }
    }

    AsyncFunction("cancelJob") { (jobId: String) in
      UploadSession.shared.cancelJob(jobId)
    }

    // iOS schedules background URLSession tasks itself; nothing to take over.
    AsyncFunction("cancelQueued") { (_: String) -> [Int] in
      []
    }

    AsyncFunction("getTasks") { () -> [[String: Any]] in
      UploadSession.shared.tasks()
    }

    AsyncFunction("drainResults") { () -> [[String: Any]] in
      ResultStore.drain()
    }
  }
}

/// Hands iOS's background-session wake-up to the upload session so finished transfers are processed.
public class BackgroundUploaderAppDelegateSubscriber: ExpoAppDelegateSubscriber {
  public func application(
    _ application: UIApplication,
    handleEventsForBackgroundURLSession identifier: String,
    completionHandler: @escaping () -> Void
  ) {
    guard identifier == UploadSession.identifier else { return }
    UploadSession.shared.backgroundCompletionHandler = completionHandler
    UploadSession.shared.reconnect()
  }
}
