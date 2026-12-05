// The plugin's legacy click waiter adds a timer to the main NSRunLoop from a
// background thread. UserNotifications delivers clicks to a delegate instead.
use super::{
    dispatch_click, unfocused_window, warn_result, DesktopNotification, NotificationTarget,
};
use block2::{DynBlock, RcBlock};
use objc2::{
    define_class,
    rc::Retained,
    runtime::{Bool, ProtocolObject},
    AnyThread, DefinedClass, MainThreadMarker,
};
use objc2_foundation::{
    ns_string, NSBundle, NSDictionary, NSError, NSObject, NSObjectProtocol, NSString, NSUUID,
};
use objc2_user_notifications::{
    UNAuthorizationOptions, UNMutableNotificationContent, UNNotification,
    UNNotificationDefaultActionIdentifier, UNNotificationPresentationOptions,
    UNNotificationRequest, UNNotificationResponse, UNUserNotificationCenter,
    UNUserNotificationCenterDelegate,
};
use tauri::{AppHandle, Manager};

define_class!(
    #[unsafe(super(NSObject))]
    #[name = "MarisaNotificationDelegate"]
    #[ivars = AppHandle]
    pub(super) struct NotificationDelegate;

    unsafe impl NSObjectProtocol for NotificationDelegate {}

    unsafe impl UNUserNotificationCenterDelegate for NotificationDelegate {
        #[unsafe(method(userNotificationCenter:willPresentNotification:withCompletionHandler:))]
        fn will_present(
            &self,
            _center: &UNUserNotificationCenter,
            _notification: &UNNotification,
            completion: &DynBlock<dyn Fn(UNNotificationPresentationOptions)>,
        ) {
            let options = if should_present(self.ivars()) {
                if objc2::available!(macos = 11.0) {
                    UNNotificationPresentationOptions::Banner
                        | UNNotificationPresentationOptions::List
                } else {
                    // Alert is the supported presentation option on macOS 10.14 and 10.15.
                    #[allow(deprecated)]
                    UNNotificationPresentationOptions::Alert
                }
            } else {
                UNNotificationPresentationOptions::empty()
            };
            completion.call((options,));
        }

        #[unsafe(method(userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:))]
        fn did_receive_response(
            &self,
            _center: &UNUserNotificationCenter,
            response: &UNNotificationResponse,
            completion: &DynBlock<dyn Fn()>,
        ) {
            if let Some(target) = notification_target(response) {
                dispatch_click(self.ivars(), target);
            }
            completion.call(());
        }
    }
);

fn should_present(app: &AppHandle) -> bool {
    if MainThreadMarker::new().is_some() {
        return unfocused_window(app).is_some();
    }
    // Keep the Objective-C completion block on its delegate thread.
    let (tx, rx) = std::sync::mpsc::channel();
    let handle = app.clone();
    if let Err(error) = app.run_on_main_thread(move || {
        let _ = tx.send(unfocused_window(&handle).is_some());
    }) {
        log::warn!("Could not check notification window state: {error}");
        return false;
    }
    // A suspended or exiting event loop may accept the task without servicing it.
    rx.recv_timeout(std::time::Duration::from_secs(1))
        .unwrap_or(false)
}

pub(super) fn register_clicks(app: &AppHandle) {
    let bundle = NSBundle::mainBundle();
    if bundle.bundleIdentifier().is_none() || !bundle.bundlePath().to_string().ends_with(".app") {
        return;
    }

    let delegate = NotificationDelegate::alloc().set_ivars(app.clone());
    // SAFETY: the subclass has initialized ivars and uses NSObject's initializer.
    let delegate: Retained<NotificationDelegate> =
        unsafe { objc2::msg_send![super(delegate), init] };
    UNUserNotificationCenter::currentNotificationCenter()
        .setDelegate(Some(ProtocolObject::from_ref(&*delegate)));
    // The center's delegate reference is weak.
    app.manage(delegate);
}

fn notification_target(response: &UNNotificationResponse) -> Option<NotificationTarget> {
    // SAFETY: the framework exports this immutable NSString constant.
    if &*response.actionIdentifier() != unsafe { UNNotificationDefaultActionIdentifier } {
        return None;
    }

    let info = response.notification().request().content().userInfo();
    let id = |key: &NSString| {
        info.objectForKey(key)?
            .downcast::<NSString>()
            .ok()
            .map(|value| value.to_string())
    };
    NotificationTarget::from_ids(&id(ns_string!("projectId"))?, &id(ns_string!("sessionId"))?)
}

pub(super) fn show(app: AppHandle, notification: DesktopNotification) {
    UNUserNotificationCenter::currentNotificationCenter()
        .requestAuthorizationWithOptions_completionHandler(
            UNAuthorizationOptions::Alert,
            &RcBlock::new(move |granted: Bool, error: *mut NSError| {
                // SAFETY: the framework supplies either nil or an NSError valid for this call.
                if let Some(error) = unsafe { error.as_ref() } {
                    log::warn!("Could not authorize desktop notifications: {error}");
                } else if granted.as_bool() {
                    let handle = app.clone();
                    let notification = notification.clone();
                    warn_result(
                        app.run_on_main_thread(move || {
                            if unfocused_window(&handle).is_some() {
                                deliver(&notification);
                            }
                        }),
                        "dispatch macOS notification",
                    );
                } else {
                    log::warn!("Desktop notifications are disabled in macOS settings");
                }
            }),
        );
}

fn deliver(notification: &DesktopNotification) {
    let content = UNMutableNotificationContent::new();
    content.setTitle(&NSString::from_str(notification.title()));
    content.setBody(&NSString::from_str(&notification.body));
    let info = NSDictionary::from_slices(
        &[ns_string!("projectId"), ns_string!("sessionId")],
        &[
            &*NSString::from_str(&notification.target.project_id),
            &*NSString::from_str(&notification.target.session_id),
        ],
    );
    // SAFETY: keys and values are immutable strings, which are valid property list objects.
    unsafe { content.setUserInfo(info.cast_unchecked()) };
    let request = UNNotificationRequest::requestWithIdentifier_content_trigger(
        &NSUUID::new().UUIDString(),
        &content,
        None,
    );
    UNUserNotificationCenter::currentNotificationCenter()
        .addNotificationRequest_withCompletionHandler(
            &request,
            Some(&RcBlock::new(|error: *mut NSError| {
                // SAFETY: the framework supplies either nil or an NSError valid for this call.
                if let Some(error) = unsafe { error.as_ref() } {
                    log::warn!("Could not show macOS notification: {error}");
                }
            })),
        );
}
