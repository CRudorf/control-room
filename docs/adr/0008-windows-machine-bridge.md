# A Windows machine is reached through a bridge on ssh's own streams

herdr on Windows listens on a named pipe, which ssh can't forward, and Windows has none of the commands the board runs on a Mac or Linux Machine. So one ssh runs `scripts/herdr-bridge.cjs` in Node there, passed whole on the command line, and herdr's requests and each git command go through its stdin and stdout.

We rejected a small server on a localhost port there: any program on that computer could then control its agents, and it would have to be installed and kept running. The bridge opens no port, installs nothing, and ends with its ssh.

The cost: the machine needs Node, its sshd has to keep cmd as its shell (the default), the script has to fit cmd's line limit (a test checks it), and nothing is copied there, so Routines don't run on a Windows machine.
