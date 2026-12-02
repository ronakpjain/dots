import EventKit
import Foundation

private struct Block: Encodable {
    let start: Int
    let finish: Int
    let title: String
}

@main
struct NotesCalendar {
    static func main() async {
        do {
            let store = EKEventStore()
            switch EKEventStore.authorizationStatus(for: .event) {
            case .fullAccess:
                break
            case .denied, .restricted:
                throw CalendarError.accessDenied
            default:
                guard try await store.requestFullAccessToEvents() else {
                    throw CalendarError.accessDenied
                }
            }

            let calendar = Calendar.current
            let start = calendar.startOfDay(for: Date())
            guard let finish = calendar.date(byAdding: .day, value: 1, to: start) else {
                throw CalendarError.invalidDay
            }

            func minutes(_ date: Date, roundUp: Bool = false) -> Int {
                if date <= start { return 0 }
                if date >= finish { return 1440 }
                let time = calendar.dateComponents([.hour, .minute, .second], from: date)
                return (time.hour ?? 0) * 60 + (time.minute ?? 0)
                    + (roundUp && (time.second ?? 0) > 0 ? 1 : 0)
            }

            let predicate = store.predicateForEvents(withStart: start, end: finish, calendars: nil)
            let blocks: [Block] = store.events(matching: predicate).compactMap { event in
                guard event.status != .canceled, event.availability != .free,
                    event.attendees?.contains(where: {
                        $0.isCurrentUser && $0.participantStatus == .declined
                    }) != true,
                    let eventStart = event.startDate, let eventFinish = event.endDate,
                    eventStart < finish, eventFinish > start, eventStart < eventFinish
                else { return nil }

                let first = minutes(eventStart)
                let last = minutes(eventFinish, roundUp: true)
                if last <= first {
                    // An event can cross the repeated hour when clocks go back.
                    return Block(start: last, finish: min(first + 60, 1440), title: event.title ?? "Busy")
                }
                return Block(start: first, finish: last, title: event.title ?? "Busy")
            }
            FileHandle.standardOutput.write(try JSONEncoder().encode(blocks))
        } catch {
            FileHandle.standardError.write(Data("\(error.localizedDescription)\n".utf8))
            exit(1)
        }
    }
}

private enum CalendarError: LocalizedError {
    case accessDenied, invalidDay

    var errorDescription: String? {
        switch self {
        case .accessDenied:
            "Allow Calendar access in System Settings → Privacy & Security → Calendars."
        case .invalidDay:
            "Could not determine today's calendar date."
        }
    }
}
