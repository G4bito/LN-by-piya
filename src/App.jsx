import { lazy, Suspense, useState, useEffect, useMemo } from 'react';
import { enqueueNotifications, notificationTitle } from './notificationUi';
import Navbar, { NotificationIcon } from './components/Navbar';
import { subscribeToAuthChanges, logOut, createOrUpdateCustomerRecord, getCustomerProfile, updateUserStatus, resolveUserAuthorization, listenToPortfolio, listenToBusinessSettings, listenToUserBookings, listenToCustomerNotifications, markCustomerNotificationsRead, addPortfolioItem, updatePortfolioItem, deletePortfolioItem, deleteImageFile, uploadImageFile } from './firebase';
import { SERVICES } from './constants/services';
import { isValidPhoneNumber } from './validation';
import { createServiceBookingSelection, getBookingNailArt, serviceSupportsNailArt } from './bookingPricing';
import { normalizeBusinessSettings } from './businessSettings';
import { getAccountAccessErrorMessage } from './authFlow';

const HomePage = lazy(() => import('./pages/HomePage'));
const BookingPage = lazy(() => import('./pages/BookingPage'));
const Login = lazy(() => import('./pages/Login'));
const AdminPage = lazy(() => import('./pages/AdminPage'));
const PortfolioPage = lazy(() => import('./pages/PortfolioPage'));
const ProfilePage = lazy(() => import('./pages/ProfilePage'));

const CUSTOMER_NOTIFICATION_LIMIT = 20;

function getCustomerNotificationStorageKey(uid) {
  return `luxe-nails-booking-notifications:${uid}`;
}

function readToastIds(uid) {
  try {
    const ids = JSON.parse(localStorage.getItem(getCustomerNotificationStorageKey(uid) + ':shown') || '[]');
    return Array.isArray(ids) ? ids : [];
  } catch {
    return [];
  }
}

function readCustomerNotifications(uid) {
  if (!uid || typeof window === 'undefined') return [];
  try {
    const parsed = JSON.parse(window.localStorage.getItem(getCustomerNotificationStorageKey(uid)) || '[]');
    return Array.isArray(parsed) ? parsed.slice(0, CUSTOMER_NOTIFICATION_LIMIT) : [];
  } catch (error) {
    console.warn('Unable to read booking notifications', error);
    return [];
  }
}

function writeCustomerNotifications(uid, notifications) {
  if (!uid || typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(
      getCustomerNotificationStorageKey(uid),
      JSON.stringify(notifications.slice(0, CUSTOMER_NOTIFICATION_LIMIT))
    );
  } catch (error) {
    console.warn('Unable to save booking notifications', error);
  }
}

function createBookingConfirmationNotification(booking) {
  const service = SERVICES.find((item) => item.id === booking.service);
  const serviceName = service?.title || String(booking.service || 'Appointment').replace(/[-_]/g, ' ');
  const schedule = [booking.date, booking.time].filter(Boolean).join(' at ');
  return {
    id: `booking-confirmed:${booking.id}`,
    bookingId: booking.id,
    message: `${serviceName}${schedule ? ` on ${schedule}` : ''} was accepted by the admin.`,
    createdAt: booking.updatedAt || new Date().toISOString(),
    read: false,
  };
}

function getNotificationTimestamp(notification) {
  if (typeof notification?.createdAt === 'number') return notification.createdAt;
  const parsed = Date.parse(notification?.createdAt || '');
  return Number.isFinite(parsed) ? parsed : 0;
}

function playCustomerNotificationSound() {
  try {
    const AudioContext = window.AudioContext || window.webkitAudioContext;
    if (!AudioContext) return;
    const context = new AudioContext();

    const playChime = async () => {
      if (context.state === 'suspended') await context.resume();
      const now = context.currentTime;
      [659.25, 880].forEach((frequency, index) => {
        const oscillator = context.createOscillator();
        const gain = context.createGain();
        const startAt = now + index * 0.14;
        oscillator.type = 'sine';
        oscillator.frequency.value = frequency;
        gain.gain.setValueAtTime(0.0001, startAt);
        gain.gain.exponentialRampToValueAtTime(0.12, startAt + 0.025);
        gain.gain.exponentialRampToValueAtTime(0.0001, startAt + 0.34);
        oscillator.connect(gain);
        gain.connect(context.destination);
        oscillator.start(startAt);
        oscillator.stop(startAt + 0.36);
      });
      window.setTimeout(() => context.close().catch(() => {}), 850);
    };

    playChime().catch((error) => console.warn('Booking notification sound was blocked', error));
  } catch (error) {
    console.warn('Booking notification sound failed', error);
  }
}

async function uploadPortfolioImages(file, portfolioId, progressCallback) {
  const imageUpload = await uploadImageFile(file, 'portfolio', (progress) => {
    progressCallback?.(Math.round(progress * 0.8));
  }, { pathSegments: [portfolioId], returnMetadata: true });

  let thumbnailUpload = imageUpload;
  try {
    thumbnailUpload = await uploadImageFile(file, 'portfolio-thumbnails', (progress) => {
      progressCallback?.(80 + Math.round(progress * 0.2));
    }, { maxDimension: 720, quality: 0.84, pathSegments: [portfolioId], returnMetadata: true });
  } catch (error) {
    console.warn('Portfolio thumbnail upload failed; using the optimized full image.', error);
    progressCallback?.(100);
  }

  return {
    image: imageUpload.url,
    imageUrl: imageUpload.url,
    storagePath: imageUpload.storagePath,
    imageStoragePath: imageUpload.storagePath,
    imageContentType: imageUpload.contentType,
    imageSize: imageUpload.size,
    originalFileName: imageUpload.originalFileName,
    thumbnail: thumbnailUpload.url,
    thumbnailUrl: thumbnailUpload.url,
    thumbnailStoragePath: thumbnailUpload.storagePath,
    thumbnailContentType: thumbnailUpload.contentType,
    thumbnailSize: thumbnailUpload.size,
  };
}

async function cleanUpUploadedPortfolioImages(item) {
  const paths = [...new Set([
    item?.storagePath,
    item?.imageStoragePath,
    item?.thumbnailStoragePath,
  ].filter(Boolean))];
  const results = await Promise.allSettled(paths.map((path) => deleteImageFile(path)));
  results.forEach((result, index) => {
    if (result.status === 'rejected') {
      console.warn('Unable to clean up an uploaded portfolio image.', {
        path: paths[index],
        code: result.reason?.code || 'storage/unknown',
      });
    }
  });
}

function App() {
  const [currentPage, setCurrentPage] = useState('home');
  const [selectedService, setSelectedService] = useState(null);
  const [rescheduleBooking, setRescheduleBooking] = useState(null);
  const [works, setWorks] = useState([]);
  const [businessInfo, setBusinessInfo] = useState(() => normalizeBusinessSettings());
  const [businessSettingsLoading, setBusinessSettingsLoading] = useState(true);
  const [businessSettingsError, setBusinessSettingsError] = useState('');
  const [isSignedIn, setIsSignedIn] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [authReady, setAuthReady] = useState(false);
  const [pendingBooking, setPendingBooking] = useState(false);
  const [showBookingPrompt, setShowBookingPrompt] = useState(false);
  const [bookingPromptKey, setBookingPromptKey] = useState(0);
  const [bannerVisible, setBannerVisible] = useState(false);
  const [bannerFading, setBannerFading] = useState(false);
  const [user, setUser] = useState(null);
  const [authProcessing, setAuthProcessing] = useState(false);
  const [profileNeedsCompletion, setProfileNeedsCompletion] = useState(false);
  const [authErrorMessage, setAuthErrorMessage] = useState('');
  const [backendError, setBackendError] = useState('');
  const [customerBookings, setCustomerBookings] = useState([]);
  const [customerNotifications, setCustomerNotifications] = useState([]);
  const [appointmentNotifications, setAppointmentNotifications] = useState([]);
  const [notificationOpen, setNotificationOpen] = useState(false);
  const [toastQueue, setToastQueue] = useState([]);
  const bookingStatusToast = toastQueue[0]?.owner === user?.uid ? toastQueue[0] : null;
  const dismissToast = () => setToastQueue(queue => queue.slice(1));

  function queueUpdates(uid, items) {
    const seen = readToastIds(uid);
    setToastQueue(queue => enqueueNotifications(
      queue.filter(item => item.owner === uid),
      items.map(item => ({ ...item, owner: uid })),
      seen
    ));
  }
  const [profileNotificationTarget, setProfileNotificationTarget] = useState(null);

  const visibleCustomerNotifications = useMemo(() => {
    const notificationsById = new Map();
    [...appointmentNotifications, ...customerNotifications].forEach((notification) => {
      if (notification?.id && !notificationsById.has(notification.id)) {
        notificationsById.set(notification.id, notification);
      }
    });
    return [...notificationsById.values()]
      .sort((left, right) => getNotificationTimestamp(right) - getNotificationTimestamp(left))
      .slice(0, CUSTOMER_NOTIFICATION_LIMIT);
  }, [appointmentNotifications, customerNotifications]);

  const hideBanner = () => {
    setBannerFading(true);
    window.setTimeout(() => {
      setBannerVisible(false);
      setBannerFading(false);
    }, 220);
  };

  const hasRequiredProfileFields = (profile) => {
    const fullNameValue = String(profile?.fullName || profile?.name || '').trim();
    const phoneValue = String(profile?.phone || '').trim();
    const addressValue = String(profile?.address || '').trim();
    const hasFullName = /^[A-Za-zÀ-ÖØ-öø-ÿ' -]{2,60}$/.test(fullNameValue);
    const hasPhone = isValidPhoneNumber(phoneValue);
    const hasAddress = addressValue.length > 0;
    return hasFullName && hasPhone && hasAddress;
  };

  const loadProfileCompletion = async (authUser) => {
    try {
      const profile = await getCustomerProfile(authUser.uid, authUser.email);
      return !hasRequiredProfileFields(profile);
    } catch (error) {
      console.warn('Unable to check profile completeness', error);
      return true;
    }
  };

  const handleAddWork = async (newWork, progressCallback) => {
    const newPosition = works.length > 0 ? Math.max(...works.map((work) => Number(work.position) || 0)) + 1 : 0;
    const itemToSave = { ...newWork, position: newPosition };
    let uploadedImages = null;

    try {
      const file = itemToSave.imageFile;
      if (file instanceof File) {
        uploadedImages = await uploadPortfolioImages(file, itemToSave.id, progressCallback);
        Object.assign(itemToSave, uploadedImages);
      }
      delete itemToSave.imageFile;
      await addPortfolioItem(itemToSave);
      setWorks((prev) => {
        const exists = prev.some((w) => String(w.id) === String(itemToSave.id));
        if (exists) return prev.map((w) => (String(w.id) === String(itemToSave.id) ? { ...w, ...itemToSave } : w));
        return [{ ...itemToSave }, ...prev];
      });
    } catch (error) {
      console.error('Failed to add portfolio item:', error);
      if (uploadedImages) await cleanUpUploadedPortfolioImages(uploadedImages);
      throw error;
    }
  };

  const handleDeleteWork = async (id) => {
    try {
      const existingWork = works.find((work) => String(work.id) === String(id)) || null;
      await deletePortfolioItem(id, existingWork);
      setWorks((prevWorks) => prevWorks.filter((work) => work.id !== id));
    } catch (error) {
      console.error('Failed to delete portfolio item:', error);
      throw error;
    }
  };

  const handleUpdateWork = async (id, updates, progressCallback) => {
    let uploadedImages = null;
    try {
      const updatesToSave = { ...updates };
      const existingWork = works.find((work) => String(work.id) === String(id)) || null;

      // If there's an imageFile, keep preview in place and upload in background
      const file = updatesToSave.imageFile;
      if (file instanceof File) {
        uploadedImages = await uploadPortfolioImages(file, id, progressCallback);
        Object.assign(updatesToSave, uploadedImages);
      }

      // no file — normal update
      delete updatesToSave.imageFile;
      await updatePortfolioItem(id, updatesToSave);
      setWorks((prevWorks) => prevWorks.map((work) => (work.id === id ? { ...work, ...updatesToSave } : work)));

      if (uploadedImages && existingWork) {
        const replacementPaths = new Set([
          uploadedImages.storagePath,
          uploadedImages.imageStoragePath,
          uploadedImages.thumbnailStoragePath,
        ].filter(Boolean));
        const oldPaths = [...new Set([
          existingWork.storagePath,
          existingWork.imageStoragePath,
          existingWork.thumbnailStoragePath,
        ].filter((path) => path && !replacementPaths.has(path)))];
        const cleanupResults = await Promise.allSettled(oldPaths.map((path) => deleteImageFile(path)));
        cleanupResults.forEach((result, index) => {
          if (result.status === 'rejected') {
            console.warn('The portfolio image was replaced, but the previous stored image could not be deleted.', {
              path: oldPaths[index],
              code: result.reason?.code || 'storage/unknown',
            });
          }
        });
      }
    } catch (error) {
      console.error('Failed to update portfolio item:', error);
      if (uploadedImages) await cleanUpUploadedPortfolioImages(uploadedImages);
      throw error;
    }
  };

  const handleMoveWork = async (id, direction) => {
    const currentIndex = works.findIndex((work) => work.id === id);
    if (currentIndex === -1) return;

    const nextIndex = direction === 'up' ? currentIndex - 1 : currentIndex + 1;
    if (nextIndex < 0 || nextIndex >= works.length) return;

    const reordered = [...works];
    [reordered[currentIndex], reordered[nextIndex]] = [reordered[nextIndex], reordered[currentIndex]];
    const updatedWorks = reordered.map((work, position) => ({ ...work, position }));

    setWorks(updatedWorks);

    try {
      await Promise.all([
        updatePortfolioItem(updatedWorks[currentIndex].id, { position: updatedWorks[currentIndex].position }),
        updatePortfolioItem(updatedWorks[nextIndex].id, { position: updatedWorks[nextIndex].position }),
      ]);
    } catch (error) {
      console.error('Failed to reorder portfolio items:', error);
    }
  };

  useEffect(() => {
    if (window.location.hash === '#/admin') setCurrentPage('admin');
  }, []);

  useEffect(() => {
    let isMounted = true;
    let authEventId = 0;

    const unsubscribe = subscribeToAuthChanges(async (authUser) => {
      const eventId = ++authEventId;
      if (!isMounted) return;
      setAuthReady(false);

      if (authUser) {
        try {
          const authorization = await resolveUserAuthorization(authUser.uid, authUser.email);
          if (!isMounted || eventId !== authEventId) return;
          if (authorization.status === 'inactive') {
            setAuthErrorMessage('Your account has been deactivated. Please contact support.');
            setUser(null);
            setIsSignedIn(false);
            setIsAdmin(false);
            setProfileNeedsCompletion(false);
            setCurrentPage('admin');
            setAuthReady(true);
            setAuthProcessing(false);
            await logOut();
            return;
          }

          if (authorization.isAdmin) {
            setUser(authUser);
            setIsSignedIn(true);
            setIsAdmin(true);
            setProfileNeedsCompletion(false);
            setPendingBooking(false);
            setShowBookingPrompt(false);
            setAuthErrorMessage('');
            setCurrentPage('admin');
            setAuthReady(true);
            setAuthProcessing(false);
            return;
          }

          await createOrUpdateCustomerRecord(authUser);
          if (!isMounted || eventId !== authEventId) return;
          const needsCompletion = await loadProfileCompletion(authUser);
          if (!isMounted || eventId !== authEventId) return;
          setUser(authUser);
          setIsSignedIn(true);
          setIsAdmin(false);
          setProfileNeedsCompletion(needsCompletion);
          setAuthErrorMessage('');
          setCurrentPage((page) => (page === 'admin' ? 'home' : page));
          setAuthReady(true);
          setAuthProcessing(false);
        } catch (error) {
          if (!isMounted || eventId !== authEventId) return;
          console.error('Unable to resolve authenticated account authorization', error);
          setAuthErrorMessage(getAccountAccessErrorMessage(error));
          setUser(null);
          setIsSignedIn(false);
          setIsAdmin(false);
          setProfileNeedsCompletion(false);
          setCurrentPage('admin');
          setAuthReady(true);
          setAuthProcessing(false);
          await logOut().catch(() => {});
        }
      } else {
        setUser(null);
        setIsSignedIn(false);
        setIsAdmin(false);
        setAuthReady(true);
        setAuthProcessing(false);
        setProfileNeedsCompletion(false);
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (authReady && isSignedIn && !isAdmin && pendingBooking) {
      setPendingBooking(false);
      setShowBookingPrompt(false);
      setCurrentPage('booking');
    }
  }, [authReady, isAdmin, isSignedIn, pendingBooking]);

  useEffect(() => {
    if (authReady && !isSignedIn && currentPage === 'profile') {
      setCurrentPage('home');
    }
  }, [authReady, isSignedIn, currentPage]);

  useEffect(() => {
    if (authReady && isSignedIn && currentPage === 'admin' && !isAdmin) {
      setCurrentPage(pendingBooking ? 'booking' : 'home');
    }
  }, [authReady, currentPage, isAdmin, isSignedIn, pendingBooking]);

  useEffect(() => {
    if (authReady && isAdmin && !['admin', 'profile'].includes(currentPage)) {
      setCurrentPage('admin');
    }
  }, [authReady, isAdmin, currentPage]);

  useEffect(() => {
    const needsPortfolio = currentPage === 'home'
      || currentPage === 'portfolio'
      || (currentPage === 'admin' && isAdmin);
    if (!needsPortfolio) return undefined;

    const unsubscribe = listenToPortfolio((items) => {
      if (!Array.isArray(items)) return;
      setWorks(items);
      setBackendError('');
    }, (error) => {
      console.warn('Portfolio realtime listener failed:', error);
      const permissionDenied = String(error?.code || '').toLowerCase().includes('permission');
      setBackendError(
        permissionDenied
          ? 'Firebase denied access to the portfolio. Publish the Realtime Database rules for this project, then reload the page.'
          : 'Unable to sync the portfolio with Realtime Database. Check your connection and Firebase settings.'
      );
    }, { includeHidden: isAdmin });

    return () => unsubscribe();
  }, [currentPage, isAdmin]);

  useEffect(() => {
    return listenToBusinessSettings((settings) => {
      setBusinessInfo(normalizeBusinessSettings(settings));
      setBusinessSettingsLoading(false);
      setBusinessSettingsError('');
    }, () => {
      setBusinessSettingsLoading(false);
      setBusinessSettingsError('Booking availability could not be refreshed.');
    });
  }, []);

  useEffect(() => {
    if (!isSignedIn || isAdmin || !user?.uid) {
      setCustomerBookings([]);
      setCustomerNotifications([]);
      setNotificationOpen(false);
      setToastQueue([]);
      return undefined;
    }

    const uid = user.uid;
    setCustomerNotifications(readCustomerNotifications(uid));

    const unsubscribe = listenToUserBookings(
      uid,
      (bookings) => {
        setCustomerBookings(bookings);
        const storedNotifications = readCustomerNotifications(uid);
        const knownNotificationIds = new Set(storedNotifications.map((notification) => notification.id));
        const newNotifications = businessInfo.bookingConfirmationNotificationEnabled ? bookings
          .filter((booking) => booking.id && booking.status === 'Confirmed')
          .map(createBookingConfirmationNotification)
          .filter((notification) => !knownNotificationIds.has(notification.id))
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt))) : [];

        if (!newNotifications.length) return;

        const nextNotifications = [...newNotifications, ...storedNotifications].slice(0, CUSTOMER_NOTIFICATION_LIMIT);
        writeCustomerNotifications(uid, nextNotifications);
        setCustomerNotifications(nextNotifications);
        queueUpdates(uid, newNotifications);
        playCustomerNotificationSound();
      },
      (error) => {
        console.warn('Customer booking notifications are unavailable', error);
      }
    );

    return () => unsubscribe();
  }, [businessInfo.bookingConfirmationNotificationEnabled, isSignedIn, isAdmin, user?.uid]);

  useEffect(() => {
    if (!isSignedIn || isAdmin || !user?.uid) {
      setAppointmentNotifications([]);
      return undefined;
    }

    return listenToCustomerNotifications(
      user.uid,
      (items) => {
        setAppointmentNotifications(items);
        queueUpdates(user.uid, items);
      },
      (error) => console.warn('Customer appointment reminders are unavailable', error)
    );
  }, [isSignedIn, isAdmin, user?.uid]);

  useEffect(() => {
    if (!bookingStatusToast) return undefined;
    const { owner, id } = bookingStatusToast;
    try {
      const ids = [id, ...readToastIds(owner).filter(value => value !== id)];
      localStorage.setItem(getCustomerNotificationStorageKey(owner) + ':shown', JSON.stringify(ids.slice(0, 100)));
    } catch {
      // Private browsing may disable storage.
    }
    const timeout = window.setTimeout(dismissToast, 7000);
    return () => window.clearTimeout(timeout);
  }, [bookingStatusToast]);

  useEffect(() => {
    if (!bookingPromptKey) return;

    setBannerVisible(true);
    setBannerFading(false);

    const hideTimer = window.setTimeout(() => {
      hideBanner();
    }, 5000);

    return () => {
      window.clearTimeout(hideTimer);
    };
  }, [bookingPromptKey]);

  const goToBooking = (service) => {
    setSelectedService(service || null);
    setRescheduleBooking(null);

    if (!authReady || !isSignedIn) {
      setPendingBooking(true);
      setShowBookingPrompt(true);
      setBookingPromptKey((prev) => prev + 1);
      return;
    }

    setPendingBooking(false);
    setShowBookingPrompt(false);
    setCurrentPage('booking');
  };

  const handleBookAgain = (booking) => {
    const bookingService = SERVICES.find((serviceItem) => serviceItem.id === booking?.service);
    if (!bookingService) {
      goToBooking(null);
      return;
    }

    const selection = createServiceBookingSelection(
      bookingService,
      booking?.nailQuantity ?? booking?.repairNailsCount ?? 1,
      {
        nailArt: getBookingNailArt(booking, bookingService),
        referenceImageUrl: '',
        skipServiceStep: false,
      }
    );

    goToBooking({
      ...selection,
      openCustomization: serviceSupportsNailArt(bookingService),
    });
  };

  const goToPortfolio = () => {
    setCurrentPage('portfolio');
  };

  const handleNavigate = (page) => {
    setNotificationOpen(false);
    setProfileNotificationTarget(null);
    if (isAdmin && page !== 'admin' && page !== 'profile') {
      setCurrentPage('admin');
      return;
    }

    if (page === 'booking') {
      goToBooking(null);
    } else if (page === 'portfolio') {
      goToPortfolio();
    } else if (page === 'profile') {
      setCurrentPage('profile');
    } else {
      setCurrentPage(page);
    }
  };

  const handleToggleNotifications = () => {
    const willOpen = !notificationOpen;
    setNotificationOpen(willOpen);
    if (!willOpen || !user?.uid) return;

    const readNotifications = customerNotifications.map((notification) => ({ ...notification, read: true }));
    setCustomerNotifications(readNotifications);
    writeCustomerNotifications(user.uid, readNotifications);
    const unreadReminderIds = appointmentNotifications
      .filter((notification) => !notification.read)
      .map((notification) => notification.id);
    if (unreadReminderIds.length) {
      setAppointmentNotifications((notifications) => (
        notifications.map((notification) => ({ ...notification, read: true }))
      ));
      markCustomerNotificationsRead(user.uid, unreadReminderIds).catch((error) => {
        console.warn('Unable to mark appointment reminders as read', error);
      });
    }
  };

  const handleSelectNotification = (notification = null) => {
    setNotificationOpen(false);
    if (notification?.id === bookingStatusToast?.id) dismissToast();
    setProfileNotificationTarget(notification?.bookingId
      ? { bookingId: notification.bookingId, nonce: Date.now() }
      : null);
    setCurrentPage('profile');
  };

  const handleOpenAuth = () => {
    setShowBookingPrompt(false);
    hideBanner();
    setAuthErrorMessage('');
    if (authReady && isSignedIn) {
      setCurrentPage(isAdmin ? 'admin' : 'home');
      return;
    }
    setCurrentPage('admin');
  };

  const handleAuthStart = () => {
    setAuthProcessing(true);
  };

  const handleAuthFinish = () => {
    setAuthProcessing(false);
  };

  const handleSignOut = async () => {
    await logOut();
    setIsAdmin(false);
    setProfileNeedsCompletion(false);
    setCurrentPage('home');
  };

  const handleViewProfile = () => {
    setCurrentPage('profile');
  };

  const handleAuthSuccess = () => {
    setShowBookingPrompt(false);
    hideBanner();
    setBookingPromptKey(0);
    setAuthErrorMessage('');
  };

  const handleRescheduleBooking = (booking) => {
    const bookingService = SERVICES.find((serviceItem) => serviceItem.id === booking?.service);
    if (!bookingService || !booking?.id) return;
    setSelectedService({
      ...bookingService,
      nailQuantity: booking?.nailQuantity ?? booking?.repairNailsCount ?? 1,
      nailArt: getBookingNailArt(booking, bookingService),
      referenceImageUrl: booking.referenceImageUrl || '',
      skipServiceStep: true,
    });
    setRescheduleBooking(booking);
    setCurrentPage('booking');
  };

  useEffect(() => {
    if (!user || !isSignedIn) return undefined;

    let mounted = true;
    const checkStatus = async () => {
      try {
        const authorization = await resolveUserAuthorization(user.uid, user.email);
        if (!mounted) return;
        if (authorization.status === 'inactive') {
          await logOut();
          setAuthErrorMessage('Your account has been deactivated. Please contact support.');
          setUser(null);
          setIsSignedIn(false);
          setIsAdmin(false);
          setProfileNeedsCompletion(false);
          setCurrentPage('home');
          setAuthReady(true);
        } else if (authorization.isAdmin !== isAdmin) {
          setIsAdmin(authorization.isAdmin);
          setCurrentPage(authorization.isAdmin ? 'admin' : 'home');
        }
      } catch (error) {
        console.warn('Unable to verify account status', error);
      }
    };

    const intervalId = window.setInterval(checkStatus, 60000);
    return () => {
      mounted = false;
      window.clearInterval(intervalId);
    };
  }, [user, isAdmin, isSignedIn]);

  const handleProfileUpdated = (profileData) => {
    const fullNameValue = String(profileData?.fullName || profileData?.name || '').trim();
    const phoneValue = String(profileData?.phone || '').trim();
    const addressValue = String(profileData?.address || '').trim();
    const hasFullName = /^[A-Za-zÀ-ÖØ-öø-ÿ' -]{2,60}$/.test(fullNameValue);
    const hasPhone = isValidPhoneNumber(phoneValue);
    const hasAddress = addressValue.length > 0;
    setProfileNeedsCompletion(!(hasFullName && hasPhone && hasAddress));
  };

  const handleToggleUserStatus = async (userId, newStatus, email) => {
    try {
      await updateUserStatus(userId, newStatus, email);
    } catch (error) {
      console.error('Failed to update user status:', error);
    }
  };

  const renderPage = () => {
    switch (currentPage) {
      case 'booking':
        return (
          <BookingPage
            defaultService={selectedService}
            user={user}
            businessSettings={businessInfo}
            businessSettingsLoading={businessSettingsLoading}
            businessSettingsError={businessSettingsError}
            rescheduleBooking={rescheduleBooking}
            onViewBookings={() => { setRescheduleBooking(null); handleNavigate('profile'); }}
            onBackHome={() => { setRescheduleBooking(null); handleNavigate('home'); }}
            onEditProfile={() => { setRescheduleBooking(null); handleNavigate('profile'); }}
          />
        );
      case 'admin':
        return isAdmin ? (
          <AdminPage
            works={works}
            onAddWork={handleAddWork}
            onDeleteWork={handleDeleteWork}
            onUpdateWork={handleUpdateWork}
            onMoveWork={handleMoveWork}
            onSignOut={handleSignOut}
            onViewProfile={handleViewProfile}
            onToggleUserStatus={handleToggleUserStatus}
            businessSettings={businessInfo}
            businessSettingsLoading={businessSettingsLoading}
            businessSettingsError={businessSettingsError}
          />
        ) : isSignedIn ? (
          <HomePage onBookService={goToBooking} onViewPortfolio={goToPortfolio} works={works} businessInfo={businessInfo} />
        ) : (
          <Login
            onAuthSuccess={handleAuthSuccess}
            onAuthStart={handleAuthStart}
            onAuthFinish={handleAuthFinish}
            pendingBooking={pendingBooking}
            errorMessage={authErrorMessage}
          />
        );
      case 'portfolio':
        return <PortfolioPage works={works} onBookService={goToBooking} />;
      case 'profile':
        return (
          <ProfilePage
            user={user}
            bookings={customerBookings}
            onProfileUpdated={handleProfileUpdated}
            onBookAppointment={() => handleNavigate('booking')}
            onBookAgain={handleBookAgain}
            onRescheduleAppointment={handleRescheduleBooking}
            businessSettings={businessInfo}
            notificationTarget={profileNotificationTarget}
          />
        );
      default:
        return isAdmin ? (
          <AdminPage
            works={works}
            onAddWork={handleAddWork}
            onDeleteWork={handleDeleteWork}
            onUpdateWork={handleUpdateWork}
            onMoveWork={handleMoveWork}
            onSignOut={handleSignOut}
            onViewProfile={handleViewProfile}
            onToggleUserStatus={handleToggleUserStatus}
            businessSettings={businessInfo}
          />
        ) : (
          <HomePage onBookService={goToBooking} onViewPortfolio={goToPortfolio} works={works} businessInfo={businessInfo} />
        );
    }
  };

  if (!authReady) {
    return (
      <div className="app-shell">
        <div className="auth-loading-overlay" role="status" aria-live="polite">
          <div className="auth-loading-card">
            <div className="auth-loading-spinner" />
            <p>Checking your account…</p>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="app-shell">
      {authProcessing ? (
        <div className="auth-loading-overlay" role="status" aria-live="polite">
          <div className="auth-loading-card">
            <div className="auth-loading-spinner" />
            <p>Signing you in…</p>
          </div>
        </div>
      ) : null}
      {backendError ? (
        <section className="booking-prompt-banner is-visible" role="alert">
          <div>
            <h3>Database connection issue</h3>
            <p>{backendError}</p>
          </div>
        </section>
      ) : null}
      {bookingStatusToast && isSignedIn && !isAdmin ? (
        <aside key={bookingStatusToast.id} className="customer-booking-toast" role="status" aria-live="polite">
          <NotificationIcon item={bookingStatusToast} className="customer-booking-toast-icon" />
          <div className="customer-booking-toast-copy">
            <strong>{notificationTitle(bookingStatusToast)}</strong>
            <span>{bookingStatusToast.message}</span>
          </div>
          <button type="button" className="customer-booking-toast-view" onClick={() => handleSelectNotification(bookingStatusToast)}>View</button>
          <button type="button" className="customer-booking-toast-close" onClick={dismissToast} aria-label="Dismiss notification">×</button>
        </aside>
      ) : null}
      {currentPage === 'admin' ? null : (
        <Navbar
          currentPage={currentPage}
          onNavigate={handleNavigate}
          isSignedIn={isSignedIn}
          isAdmin={isAdmin}
          user={user}
          showProfileReminder={profileNeedsCompletion}
          notifications={visibleCustomerNotifications}
          notificationOpen={notificationOpen}
          onToggleNotifications={handleToggleNotifications}
          onSelectNotification={handleSelectNotification}
        />
      )}
      {bannerVisible ? (
        <section
          className={`booking-prompt-banner booking-signin-prompt ${bannerFading ? 'is-hiding' : 'is-visible'}`}
          role="status"
          aria-live="polite"
        >
          <div>
            <h3>Please sign in to book</h3>
            <p>Sign in first before you can reserve an appointment.</p>
          </div>
          <button type="button" className="booking-prompt-button" onClick={handleOpenAuth}>
            Sign In
          </button>
        </section>
      ) : null}
      <main>
        <Suspense
          fallback={(
            <div className="page-loading-state" role="status" aria-live="polite">
              <div className="auth-loading-spinner" />
              <span>Loading…</span>
            </div>
          )}
        >
          {renderPage()}
        </Suspense>
      </main>
    </div>
  );
}

export default App;
