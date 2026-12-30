import ExpoModulesCore
import UIKit

public final class WeworkRowMenuModule: Module {
  public func definition() -> ModuleDefinition {
    Name("WeworkRowMenu")

    View(RowMenuView.self) {
      Events("onMenuAction")
      Prop("menu") { (view, menu: RowMenu) in
        view.menu = menu
      }
      Prop("dark") { (view, dark: Bool) in
        view.overrideUserInterfaceStyle = dark ? .dark : .light
      }
    }
  }
}

private final class RowMenu: Record {
  @Field(.required) var title = ""
  @Field(.required) var disabled = true
  @Field(.required) var actions: [RowAction] = []
}

private struct RowAction: Record {
  @Field(.required) var id = ""
  @Field(.required) var title = ""
  @Field(.required) var disabled = true
  @Field var destructive = false
  @Field var icon: String?
}

private final class RowMenuView: ExpoView, UIContextMenuInteractionDelegate {
  let onMenuAction = EventDispatcher()
  private lazy var interaction = UIContextMenuInteraction(delegate: self)
  var menu: RowMenu? {
    didSet {
      if oldValue != nil { interaction.dismissMenu() }
    }
  }

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    addInteraction(interaction)
  }

  // Keep the row in the React Native layout tree. UIKit requests menu content only on hold.
  func contextMenuInteraction(
    _ interaction: UIContextMenuInteraction,
    configurationForMenuAtLocation location: CGPoint
  ) -> UIContextMenuConfiguration? {
    guard let menu, !menu.disabled, !menu.actions.isEmpty else { return nil }
    return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in
      guard self?.menu === menu else { return nil }
      let actions = menu.actions.map { item in
        var attributes: UIMenuElement.Attributes = []
        if item.disabled { attributes.insert(.disabled) }
        if item.destructive { attributes.insert(.destructive) }
        let action = UIAction(
          title: item.title,
          image: item.icon.flatMap { UIImage(systemName: $0) },
          identifier: UIAction.Identifier(item.id),
          attributes: attributes
        ) { [weak self] _ in
          guard let self, self.window != nil, self.menu === menu, !item.disabled else { return }
          self.onMenuAction(["id": item.id, "label": item.title])
        }
        action.accessibilityIdentifier = item.id
        return action
      }
      return UIMenu(title: menu.title, children: actions)
    }
  }
}
