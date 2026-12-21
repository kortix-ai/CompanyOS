import ExpoModulesCore
import UIKit

/// A tap-to-open system menu (`UIButton.menu`, Liquid Glass on iOS 26) whose
/// menu attaches ABOVE the button instead of growing over it. React Native
/// draws the button's face (its children, `pointerEvents="none"`); this view
/// only owns the touch and the menu.
///
/// SwiftUI's `Menu` morphs out of its label and covers whatever sits around
/// it: on the composer's `+` it hid the whole message field.
final class KortixMenuButtonView: ExpoView {
  let onPressAction = EventDispatcher()

  var actions: [ContextMenuAction] = [] {
    didSet { button.menu = makeMenu() }
  }
  /// Points between the button's top edge and the menu.
  var menuGap: CGFloat = 8

  private let button = AttachedMenuButton(type: .custom)

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    button.showsMenuAsPrimaryAction = true
    button.backgroundColor = .clear
    button.owner = self
    addSubview(button)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    button.frame = bounds
    // React Native mounts the face after init: keep the touch target on top.
    bringSubviewToFront(button)
  }

  override func didAddSubview(_ subview: UIView) {
    super.didAddSubview(subview)
    if subview !== button { bringSubviewToFront(button) }
  }

  func setEnabled(_ enabled: Bool) {
    button.isEnabled = enabled
  }

  private func makeMenu() -> UIMenu? {
    guard !actions.isEmpty else { return nil }
    var groups: [[UIAction]] = []
    var lastSection: Int?
    for action in actions {
      let id = action.id
      let item = UIAction(
        title: action.title,
        image: action.systemImage.flatMap { UIImage(systemName: $0) }
      ) { [weak self] _ in
        self?.onPressAction(["id": id])
      }
      if lastSection == action.section, !groups.isEmpty {
        groups[groups.count - 1].append(item)
      } else {
        groups.append([item])
      }
      lastSection = action.section
    }
    let children: [UIMenuElement] = groups.count <= 1
      ? (groups.first ?? [])
      : groups.map { UIMenu(title: "", options: .displayInline, children: $0) }
    // Fixed order: the first action stays at the top, whichever way it opens.
    let menu = UIMenu(title: "", children: children)
    return menu
  }

  fileprivate final class AttachedMenuButton: UIButton {
    weak var owner: KortixMenuButtonView?

    override func layoutSubviews() {
      super.layoutSubviews()
      preferredMenuElementOrder = .fixed
    }

    /// The menu hangs from a point just above the button's leading edge, so
    /// it opens upward and leaves the button and the field below it visible.
    override func menuAttachmentPoint(for configuration: UIContextMenuConfiguration) -> CGPoint {
      CGPoint(x: bounds.minX, y: bounds.minY - (owner?.menuGap ?? 8))
    }
  }
}
