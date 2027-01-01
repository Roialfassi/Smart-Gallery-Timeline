# Face grouping: a feasibility prototype

Not part of the app. Nothing in `src`, `public` or `electron` uses it, and it isn't packaged. It exists
to find out whether photos of one person can be put together on this computer, well enough and
privately enough. The findings are in `Docs/improvement/PHASE4.md`.

    node prototypes/faces/faces.js download <models> --agree     39 MB of models and 15 MB of runtime, checked by SHA-256
    node prototypes/faces/faces.js index <photos> <store> <models> --agree
    node prototypes/faces/faces.js groups <store>
    node prototypes/faces/faces.js merge <store> <face> <face>   these two are one person
    node prototypes/faces/faces.js split <store> <face> <face>   these two are different people
    node prototypes/faces/faces.js forget <store> <face>         delete that person's group for good
    node prototypes/faces/faces.js delete <store>                delete everything about faces

- Nothing runs without `--agree`. Photos are only read.
- Everything it learns is in one file, `<store>/faces.json`. It holds measurements of faces, which are
  biometric data in many countries, and it isn't encrypted.
- Groups have no names, and nothing suggests who somebody is.
- Merges and splits hold when photos are added. Forgotten faces aren't added again; for that, their
  photo's checksum is kept, without any measurement.
