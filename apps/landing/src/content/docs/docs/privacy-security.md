---
title: Privacy and security model
description: What Yggdrasil encrypts, who holds the keys, what the operator still sees, and the limits of the design.
---

**Your files are de-identified and encrypted in your browser before they are stored.** In an end-to-end encrypted project only its members can read them. In a server-encrypted project, the usual kind, the server holds the project's key too, so its operator is able to read them. Each project's page says which kind it is. This page explains both; where it says that only members hold a key, it speaks of end-to-end encrypted projects.

## De-identification happens on your device

Before anything is uploaded, the browser removes identifying metadata from every file:

- **DICOM** follows the PS3.15 Annex E Basic Application Confidentiality Profile, plus the options the project chose (keep longitudinal dates with a shift, keep age and sex, clean descriptions). Private tags are removed. UIDs are replaced with values keyed by a project secret, so the same study uploaded twice maps to the same new UIDs.
- **NIfTI and NRRD** headers lose their free-text fields.
- **Photographs** lose EXIF, XMP, IPTC and GPS metadata.
- **Signals** keep their samples as recorded: EDF and BDF files lose the patient and recording identification, the start date and time and their text annotations; WFDB records lose their comments (age, sex, diagnoses, medications), base time and date, and record and file names.
- **File names** are replaced by random IDs.

It happens by itself at every upload. Patients get pseudonym codes assigned by their site, or generated from the project's pattern (the site's code and a number, such as `MODENA-0001`); the real identity, and the mapping from it to the pseudonym, never enter the platform.

**What the images show is your responsibility.** Text burned into images, faces in head scans and name tags in photographs are not removed, and the upload does not look for them. A project may therefore hold personal data: only the people invited see it, and by joining they agree to keep it private. Cover what identifies a person before the data is shared: whoever creates a release to share, or shows data to the visitors of a public demo, states that they checked it, and the project's audit log records it. HEIC photos are uploaded as HEIC, with their metadata removed. Head CT and MRI can be defaced by a processor, when the installation offers one. The same holds for surface scans: a mesh's header, names and comments are removed, but a face scanned in 3D stays recognizable.

## Encryption and keys

- Each project has its own key. Its private half exists only on members' devices: it is wrapped to each member's public key and unwrapped in the browser.
- Each file and each annotation has its own key, derived from or sealed to the project key. Files are encrypted in 64 KiB chunks, so viewers download and decrypt only what they show.
- Your own keys are generated in your browser at your first sign-in, and that browser becomes a trusted device. You then choose a **data password**. The server keeps your keys only inside an encrypted bundle that your data password or a trusted device opens; it never sees the password.
- Signing in takes a code, emailed to you or, for admins who set one up, from an authenticator app; unlocking data takes your data password or a trusted device. On a new browser you type your data password, or approve the browser from a trusted one by comparing a 6-digit code on both screens. A stolen mailbox gives an attacker an empty account, not patient data.
- **Never forget your data password.** Nobody can recover or reset it, not even the operator. Changing it (on the **Security** page) loses nothing. If you forget it and have no trusted device left, you start over with new keys. An admin of each end-to-end encrypted project shares it with them only after comparing a safety code with you; server-encrypted projects open again on their own, except for an admin whose new keys rest on the emailed code alone, whom somebody confirms first. Your other sessions and your email address are told that your keys were replaced.
- In the browser, private keys live in one isolated worker, and decrypted data stays in memory: it is never written to disk caches or browser storage unencrypted. Work in progress that autosaves on the device (answers, shapes, mask strokes) is encrypted under the project key first.
- All primitives come from audited libraries (libsodium, WebCrypto, HPKE as in RFC 9180). The container format, YGG1, is [published with test vectors](/docs/specs/).

## Signing in

- **One page.** Your email, then the code we send you. On your own computer leave **Remember this browser** ticked; on a shared one untick it, and you are signed out when the browser closes.
- **Admins have a second step**: a 6-digit code from an authenticator app. Any such app does (Google Authenticator, Microsoft Authenticator, your password manager): scan the QR code, or copy the key into it. Yggdrasil asks project admins and superadmins to set it up; they can put it off for 30 days.
  - **Sign in with either code**: the one we email you, or the one your app shows. The sign-in page offers both to everybody and never says who has an app.
  - **By email, you read and annotate as always.** The first time you do something only an admin can (invite somebody, change the project, upload, make a release, open the console), Yggdrasil asks for the app's code, once for that sign-in. Signed in with the app, it does not ask.
  - **Starting over with a new data password, changing the app and getting new recovery codes take a new code from the app**, not the one you signed in with. You are never asked for an emailed code as well.
  - **You get eight recovery codes** for the day you lose your phone: keep them somewhere safe, each works once. Sign in by email and use one where the app's code is asked for. If you lose those too, the operator can reset your second step once they made sure it is you.
  - After five wrong app codes in a month from browsers your account does not know, only an emailed code signs in there. Your own remembered browsers go on.
  - Setting it up signs your other browsers out. Type these codes only on this server's own address: a false page that asks for them can sign in as you. Set it up soon: until you do, whoever gets into your mailbox can set it up in your place.
- **A new browser is announced.** Whenever your account is opened on a browser it does not know, you get an email with a button that signs that browser out. If it was not you, someone can read your email: change its password.

## Membership is signed

Project admins sign every change to a project's membership, keys, manifest and processors. Each browser verifies this signed log and pins the project's first admin on first contact, so the server cannot add a member, swap a key or change the manifest without the clients noticing. When a member's key changes, for example after they lost their devices, an admin compares a short safety code with them out of band before sharing the project key again. The code covers both people's keys and the first record of the project's signed history, so it also tells whether both see the same project. It does not cover the records since: a browser that sees the server hold back or rewrite records it already verified stays blocked until the server serves the whole history again, whatever code is compared.

## Answers are signed by their authors

Every member signs each answer they save with their own key, in the browser, over the answer's encrypted content and what it is about. The project's members all hold the project key, so the signature is what tells who wrote an answer: browsers and exports check it against the signed membership log. An answer whose signature is missing or does not match the member the server names is shown as **Author not verified** and is left out of consensus, corrections and exports. A member who starts over or leaves keeps their earlier answers verified: their old key still counts for what was written before it was replaced.

## Processors get the least access that works

An external processor receives only the keys of its job's inputs, sealed to its own public key; the browser that starts a job grants only inputs it verified to lie inside the job's target. A project admin can instead grant a processor the whole project key; every member then sees a badge saying so. Processor results arrive as proposals for people to correct, unless a task is set to take them as they are.

A processor is given the project's **root** (the hash that starts its signed history) by the admin, out of band: it refuses any other history, and the keys granted to it open only under the real one. Everything it writes is signed with its registered key, and members' browsers check that signature before showing or accepting a result. See the [processor SDK quickstart](/docs/processor-sdk/).

## Exports leave the encryption, on purpose

Only project admins export. An **export worker** (one an end-to-end encrypted project registered, or this server's own in a server-encrypted one) decrypts exactly the data the admin chose and writes a plain zip, kept behind a link until it expires (1 to 30 days) and then deleted. With this server's export worker, the operator can see the data while it is packaged, and the archive is readable on the server until it expires; a worker the institution runs keeps the host out. In an end-to-end encrypted project, the Releases page tells the admin which before the release starts, and the audit log records every step. See [Releases and exports](/docs/export/).

## Server-encrypted projects are not end-to-end encrypted

Whoever runs the installation chooses, when a project is created, who holds its key: **server encryption** (the default) or **end-to-end encryption** (for data from outside groups, for example). It can't be changed later. The project's page says which one it has, in a badge and one sentence.

- **Server encrypted.** Files are stored encrypted, and the server holds the key: its operator can read everything in the project. Nobody waits for another person: whoever is invited gets in as soon as they sign in, admins included, and someone who lost their password gets back in by themselves. Only an admin who lost their password waits, until another admin or the operator confirms it was them. The server also states who is a member and who wrote each annotation, and the operator can add an admin; the project's admins are then emailed. Whoever controls the mailbox of an annotator or a viewer, or of an admin who has not set up the second sign-in step yet, can get into that person's server-encrypted projects. Whoever controls the mailbox of an admin who has set it up sees the names of their projects and people, not the data, and changes nothing.
- **E2E encrypted.** Only members' browsers hold the key: the operator cannot read the files, cannot let anyone in, and cannot recover them. It needs two admins, and people invited wait until an admin has the app open.

In both, data is de-identified on your device before it leaves it. The kind is signed into the project's history, which every member's browser checks: the badge shows what that history says, not what the server says. An end-to-end encrypted project can never become server-encrypted.

## What the operator can see

The server needs some plaintext to route data, enforce permissions and report usage. It sees:

- accounts: email addresses, sign-in times and devices;
- projects: title, public summary, members and their roles, quotas, the manifest;
- data: how many patients, studies, series and files there are, their sizes, modality types, upload times and site;
- annotations: who annotated what and when, task progress and status, but not the content.

Clinical values, pseudonyms, descriptions, images, annotation content and processor logs are encrypted. The operator can still read them in a server-encrypted project, because the server holds its key.

## The honest limits

- **Visible metadata.** Sizes, counts, timing, modality types and task progress are visible to the operator, as listed above. The length of encrypted data reveals the length of what it encrypts.
- **Site scoping** inside a project is enforced by the server only. Every member of a project holds its key.
- **Removed members** may keep keys or data they cached before removal. Removing a member rotates the project key for new data (not in an open project, whose key the server holds anyway), but an operator working with a removed member could keep the other members writing under the old key by hiding the rotation from them.
- **The server delivers the web app.** A malicious operator could ship altered JavaScript. The app's scripts carry Subresource Integrity hashes (the browser does not check those of its workers), the web build is reproducible from a release tag, and releases are signed with published hashes, so anyone can compare what a server sends with the release ([verify what you run](/docs/install/#verify-what-you-run)). Nothing in the browser checks the page itself; self-hosting removes the need to trust another operator.
- **First contact** with a project or a member's key is trust on first use, and the server can tell which browsers are on first contact. Safety codes let people verify keys and the project's history out of band.
- **A trusted device** unlocks the keys for anyone who can use that browser profile. Locking only clears the keys from memory; remove the device, or never trust shared computers (on one, say so at sign-in: it is forgotten when you sign out, and your data password opens it again).
- **Your data password** protects your keys if the server's storage leaks: whoever has the encrypted bundle can try to guess it, slowed down by Argon2id. Use a long password that you use nowhere else, ideally from a password manager. Script running in the app on that profile (an injected script, a malicious dependency) could copy the keys for good.
- **Invitees' email addresses** are in the project's signed history, which every member and processor reads.
- **The email code alone can start over**, except where an admin has set up the second step. Whoever takes over your mailbox can give your account new keys. They open no end-to-end encrypted project until an admin of it compares a safety code with you, but they do open the server-encrypted ones where you are an annotator or a viewer. Never confirm a safety code you did not see yourself, and tell your admins if you get a notice you did not expect.
- **An approved device gets your keys.** Approve only your own devices, and only when both screens show the same code.
- **Server-encrypted projects** are readable by the operator, by design (above).
- **Export archives are not encrypted.** Until it expires, an archive on the server can be read by whoever holds its link (and its code, when the link has one), by the operator, and by anyone with access to the server's storage.
- **Lost keys mean lost data.** If every admin of an end-to-end encrypted project loses access to their keys, nobody can recover the data, including the operator. These projects need at least two admins, and every member keeps a data password.

## Reporting a vulnerability

See the [security policy](/security/).
