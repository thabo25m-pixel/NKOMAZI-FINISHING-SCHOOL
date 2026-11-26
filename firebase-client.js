const firebaseReady = (detail) => {
  window.dispatchEvent(new CustomEvent("nfs-firebase-ready", { detail }));
};

const isConfigured = (config) =>
  config &&
  config.apiKey &&
  !config.apiKey.startsWith("YOUR_") &&
  config.projectId &&
  !config.projectId.startsWith("YOUR_") &&
  config.authDomain &&
  !config.authDomain.startsWith("YOUR_") &&
  config.storageBucket &&
  !config.storageBucket.startsWith("YOUR_") &&
  config.messagingSenderId &&
  !config.messagingSenderId.startsWith("YOUR_") &&
  config.appId &&
  !config.appId.startsWith("YOUR_");

const isAppCheckConfigured = (config) =>
  Boolean(config?.appCheckSiteKey && !config.appCheckSiteKey.startsWith("YOUR_"));

try {
  const config = window.NFS_FIREBASE_CONFIG;
  if (!isConfigured(config)) {
    firebaseReady({ configured: false });
  } else {
    const [appSdk, authSdk, firestore, storageSdk] = await Promise.all([
      import("https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js"),
      import("https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js"),
      import("https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js"),
      import("https://www.gstatic.com/firebasejs/11.10.0/firebase-storage.js")
    ]);

    const app = appSdk.initializeApp(config);
    const appCheckConfigured = isAppCheckConfigured(config);
    if (appCheckConfigured) {
      const appCheckSdk = await import(
        "https://www.gstatic.com/firebasejs/11.10.0/firebase-app-check.js"
      );
      appCheckSdk.initializeAppCheck(app, {
        provider: new appCheckSdk.ReCaptchaV3Provider(config.appCheckSiteKey),
        isTokenAutoRefreshEnabled: true
      });
    }
    const auth = authSdk.getAuth(app);
    const db = firestore.getFirestore(app);
    const storage = storageSdk.getStorage(app);
    const adminEmail = "nkomazifinishingschool2018@gmail.com";
    const creatorEmail = "thabo.25m@gmail.com";

    const api = {
      configured: true,
      get currentUser() {
        return auth.currentUser;
      },
      isAdmin(user) {
        return Boolean(
          user &&
          user.email?.toLowerCase() === adminEmail &&
          user.emailVerified
        );
      },
      isCreator(user) {
        return Boolean(
          user &&
          user.email?.toLowerCase() === creatorEmail &&
          user.emailVerified
        );
      },
      isApplicant(user) {
        return Boolean(
          user &&
          user.email &&
          user.emailVerified &&
          user.providerData.some((provider) => provider.providerId === "password") &&
          user.email.toLowerCase() !== adminEmail &&
          user.email.toLowerCase() !== creatorEmail
        );
      },
      async createAccount(email, password) {
        const normalizedEmail = email.trim().toLowerCase();
        if (normalizedEmail === adminEmail || normalizedEmail === creatorEmail) {
          throw new Error("School admin and creator accounts must be created privately in Firebase Console.");
        }
        const result = await authSdk.createUserWithEmailAndPassword(
          auth,
          normalizedEmail,
          password
        );
        try {
          await authSdk.sendEmailVerification(result.user);
        } catch (error) {
          throw new AggregateError(
            [error],
            "The account was created, but the verification email could not be sent. Sign in and try resending it."
          );
        }
        return result.user;
      },
      async signIn(email, password) {
        return authSdk.signInWithEmailAndPassword(auth, email.trim().toLowerCase(), password);
      },
      async sendVerificationEmail() {
        if (!auth.currentUser) throw new Error("Sign in before requesting email verification.");
        await authSdk.sendEmailVerification(auth.currentUser);
      },
      async refreshCurrentUser() {
        if (!auth.currentUser) throw new Error("Sign in before checking email verification.");
        await authSdk.reload(auth.currentUser);
        await authSdk.getIdToken(auth.currentUser, true);
        return auth.currentUser;
      },
      async sendPasswordReset(email) {
        await authSdk.sendPasswordResetEmail(auth, email.trim().toLowerCase());
      },
      async signOut() {
        return authSdk.signOut(auth);
      },
      async submitApplication(record, files) {
        const user = auth.currentUser;
        if (!api.isApplicant(user)) {
          throw new Error("Sign in with an applicant account and verify its email before submitting.");
        }
        if (String(record.email || "").trim().toLowerCase() !== user.email.toLowerCase()) {
          throw new Error("Use the same email address as your verified applicant account.");
        }
        const applicationRef = firestore.doc(db, "applications", record.ref);
        const existing = await firestore.getDoc(applicationRef);
        if (existing.exists()) {
          if (existing.data().ownerUid !== user.uid) {
            throw new Error("This application reference is already in use.");
          }
          return existing.id;
        }

        const uploadedPaths = [];
        const attachments = { proof: "", results: "" };
        let firestoreWriteStarted = false;
        try {
          for (const [kind, file] of Object.entries(files)) {
            if (!file) continue;
            const extension = file.name.split(".").pop().toLowerCase();
            const contentType = file.type || ({
              pdf: "application/pdf",
              jpg: "image/jpeg",
              jpeg: "image/jpeg",
              png: "image/png"
            }[extension] || "");
            if (!["application/pdf", "image/jpeg", "image/png"].includes(contentType)) {
              throw new Error("Choose a PDF, JPG or PNG document.");
            }
            const path = `applications/${record.ref}/${kind}`;
            const fileRef = storageSdk.ref(storage, path);
            await storageSdk.uploadBytes(fileRef, file, {
              contentType,
              customMetadata: { ownerUid: user.uid }
            });
            uploadedPaths.push(path);
            attachments[kind] = path;
          }

          const { sent, docs, update, cloudId, ...application } = record;
          const payload = {
            ...application,
            email: user.email,
            attachments,
            ownerUid: user.uid,
            status: "New",
            paid: false,
            notes: "",
            createdAt: firestore.serverTimestamp()
          };
          firestoreWriteStarted = true;
          await firestore.setDoc(applicationRef, payload);
          return applicationRef.id;
        } catch (error) {
          if (firestoreWriteStarted) {
            try {
              const saved = await firestore.getDoc(applicationRef);
              if (saved.exists() && saved.data().ownerUid === user.uid) {
                return saved.id;
              }
            } catch (verificationError) {
              throw new AggregateError(
                [error, verificationError],
                "The submission result could not be confirmed. Keep this page open and contact the school before trying again."
              );
            }
          }
          const cleanup = await Promise.allSettled(
            uploadedPaths.map((path) =>
              storageSdk.deleteObject(storageSdk.ref(storage, path))
            )
          );
          const cleanupError = cleanup.find((result) => result.status === "rejected");
          if (cleanupError) {
            throw new AggregateError(
              [error, cleanupError.reason],
              "The application could not be saved and uploaded files could not be cleaned up."
            );
          }
          throw error;
        }
      },
      async listApplications() {
        if (!api.isAdmin(auth.currentUser)) {
          throw new Error("Sign in with the verified school admin account.");
        }
        const result = await firestore.getDocs(
          firestore.query(
            firestore.collection(db, "applications"),
            firestore.orderBy("createdAt", "desc")
          )
        );
        return result.docs.map((entry) => ({ ...entry.data(), cloudId: entry.id }));
      },
      async listMyApplications() {
        const user = auth.currentUser;
        if (!api.isApplicant(user)) {
          throw new Error("Sign in with a verified applicant account to view applications.");
        }
        const result = await firestore.getDocs(
          firestore.query(
            firestore.collection(db, "applications"),
            firestore.where("ownerUid", "==", user.uid)
          )
        );
        return result.docs
          .map((entry) => ({ ...entry.data(), cloudId: entry.id }))
          .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0));
      },
      async addAdminRecord(record) {
        const user = auth.currentUser;
        if (!api.isAdmin(user)) throw new Error("Sign in with the school admin account.");
        const duplicate = await firestore.getDocs(
          firestore.query(
            firestore.collection(db, "applications"),
            firestore.where("ref", "==", record.ref)
          )
        );
        if (!duplicate.empty) throw new Error(`Application ${record.ref} already exists.`);
        const saved = {
          ...record,
          ownerUid: user.uid,
          attachments: record.attachments || { proof: "", results: "" },
          createdAt: firestore.serverTimestamp()
        };
        await firestore.setDoc(firestore.doc(db, "applications", record.ref), saved);
        return { ...record, cloudId: record.ref };
      },
      async updateApplication(cloudId, changes) {
        if (!api.isAdmin(auth.currentUser)) {
          throw new Error("Sign in with the verified school admin account.");
        }
        await firestore.updateDoc(
          firestore.doc(db, "applications", cloudId),
          changes
        );
      },
      async deleteApplication(application) {
        if (!api.isAdmin(auth.currentUser)) {
          throw new Error("Sign in with the verified school admin account.");
        }
        const paths = Object.values(application.attachments || {}).filter(Boolean);
        await Promise.all(
          paths.map(async (path) => {
            try {
              await storageSdk.deleteObject(storageSdk.ref(storage, path));
            } catch (error) {
              if (error.code !== "storage/object-not-found") throw error;
            }
          })
        );
        await firestore.deleteDoc(
          firestore.doc(db, "applications", application.cloudId || application.ref)
        );
      },
      async downloadAttachment(path, fileName) {
        if (!api.isAdmin(auth.currentUser) && !api.isApplicant(auth.currentUser)) {
          throw new Error("Sign in with an authorised account to download this document.");
        }
        const data = await storageSdk.getBytes(storageSdk.ref(storage, path));
        const url = URL.createObjectURL(new Blob([data]));
        const link = document.createElement("a");
        link.href = url;
        link.download = fileName || "application-document";
        link.click();
        setTimeout(() => URL.revokeObjectURL(url), 4000);
      }
    };

    window.NFS_FIREBASE = api;
    authSdk.onAuthStateChanged(auth, (user) => {
      window.dispatchEvent(
        new CustomEvent("nfs-auth-change", {
          detail: {
            user,
            isAdmin: api.isAdmin(user),
            isCreator: api.isCreator(user),
            isApplicant: api.isApplicant(user)
          }
        })
      );
    });
    firebaseReady({ configured: true, appCheckConfigured });
  }
} catch (error) {
  console.error("Firebase could not be initialized:", error);
  firebaseReady({ configured: false, error });
}
