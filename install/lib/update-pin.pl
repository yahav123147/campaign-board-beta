# Loaded before checkout; data-only journal and atomic saved-guide publication.
use strict;
use warnings;
use Fcntl qw(:DEFAULT :mode);
use File::Temp qw(tempfile);
use JSON::PP;
use Encode qw(decode);
use IO::Handle;
use Digest::SHA qw(sha256_hex);
umask 0077;
my ($command, $state, @args) = @ARGV;
my $json = JSON::PP->new->canonical;
sub enter {
    my ($path) = @_;
    sysopen(my $dir, $path, O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or die;
    my @s = stat $dir;
    die unless S_ISDIR($s[2]) && $s[4] == $< && ($s[2] & 0777) == 0700;
    chdir $dir or die;
    return $dir;
}
sub bytes {
    my ($path) = @_;
    sysopen(my $in, $path, O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or die;
    my @s = stat $in;
    die unless S_ISREG($s[2]) && $s[4] == $< && $s[3] == 1 && $s[7] <= 1048576;
    local $/; my $body = <$in>; close $in or die;
    return $body;
}
sub safe {
    my ($path) = @_; my @s = lstat $path;
    die if @s && !(S_ISREG($s[2]) && $s[4] == $< && $s[3] == 1);
}
sub atomic {
    my ($path, $body) = @_;
    safe($path);
    my ($out, $tmp) = tempfile('.pin.XXXXXX', DIR => '.', UNLINK => 1);
    chmod 0600, $out or die;
    print $out $body or die;
    $out->flush or die; $out->sync or die; close $out or die;
    safe($path); rename $tmp, $path or die;
    # Some filesystems do not support syncing a directory. Attempt it on each rename.
    sysopen(my $directory, ".", O_RDONLY|O_NOFOLLOW) or die;
    $directory->sync; close $directory or die;
}
sub coordinates {
    my ($body) = @_;
    die unless (() = $body =~ /<!-- BEGIN MAC ENTRY SHA256 -->/g) == 1 &&
        (() = $body =~ /<!-- END MAC ENTRY SHA256 -->/g) == 1;
    $body =~ /<!-- BEGIN MAC ENTRY SHA256 -->\n```text\n([a-f0-9]{64})  install\/mac\/bootstrap.sh\n```\nrepository: ([A-Za-z0-9-]{1,39}\/([A-Za-z0-9._-]{1,100}))\nsha: ([a-f0-9]{40})\n(?:pending-sha: [a-f0-9]{40}\npending-bootstrap-sha256: [a-f0-9]{64}\n)?<!-- END MAC ENTRY SHA256 -->/ or die;
    my ($hash, $repo, $leaf, $sha) = ($1, $2, $3, $4);
    die if $leaf eq '.' || $leaf eq '..';
    return ($repo, $sha, $hash);
}
sub journal {
    my $j = $json->decode(bytes('update.pending-pin'));
    die unless ref($j) eq 'HASH' && $j->{dir} =~ /\A\.update-pin\.[A-Za-z0-9]{8}\z/ &&
        $j->{previous} =~ /\A[a-f0-9]{40}\z/ && $j->{target} =~ /\A[a-f0-9]{40}\z/ &&
        $j->{tag} =~ /\Amac-v[0-9]+\.[0-9]+\.[0-9]+\z/ && $j->{stopped} =~ /\A(?:yes|no)\z/;
    my $dir = enter($j->{dir});
    for my $file (qw(previous.md saved.md recovery.md)) {
        die unless sha256_hex(bytes($file)) eq $j->{$file};
    }
    return ($j, $dir);
}
my $ok = eval {
    my $anchor = enter($state);
    if ($command eq 'recorded') {
        my ($root, $target) = @args;
        my $record = JSON::PP->new->utf8->decode(bytes('install-state.json'));
        die unless ref($record) eq 'HASH' && $record->{boardRoot} eq decode("UTF-8", $root, 1) &&
            $record->{releaseCommit} eq $target;
    } elsif ($command eq 'repo') {
        my ($repo, $sha) = coordinates(bytes('INSTALL-WITH-CLAUDE.md'));
        print "$repo\n$sha\n";
    } elsif ($command eq 'prepare') {
        my ($dir, $previous, $target, $tag, $stopped) = @args;
        die if -e 'update.pending-pin' || -l 'update.pending-pin';
        die unless $dir =~ /\A\.update-pin\.[A-Za-z0-9]{8}\z/;
        my $old = bytes('INSTALL-WITH-CLAUDE.md');
        die unless $old =~ /^## Interrupted update recovery$/m;
        die if $old =~ /^pending-(?:sha|bootstrap-sha256):/m;
        my ($repo, $sha) = coordinates($old); die unless $sha eq $previous;
        my $folder = enter($dir);
        my $new = bytes('saved.md');
        my ($new_repo, $new_sha, $boot_hash) = coordinates($new);
        die unless $repo eq $new_repo && $new_sha eq $target;
        my $recovery = $old;
        $recovery =~ s/<!-- END MAC ENTRY SHA256 -->/pending-sha: $target\npending-bootstrap-sha256: $boot_hash\n<!-- END MAC ENTRY SHA256 -->/;
        die if length($recovery) > 1048576;
        atomic('previous.md', $old); atomic('recovery.md', $recovery);
        my $j = { dir => $dir, previous => $previous, target => $target, tag => $tag, stopped => $stopped,
            'previous.md' => sha256_hex($old), 'saved.md' => sha256_hex($new), 'recovery.md' => sha256_hex($recovery) };
        chdir $anchor or die;
        atomic('update.pending-pin', $json->encode($j));
        # The shell publishes recovery before every checkout, including resumed ones.
    } else {
        my ($j, $folder) = journal();
        if ($command eq 'read') {
            print join("\n", @$j{qw(previous target tag dir stopped)}), "\n";
        } elsif ($command eq 'verify-bootstrap') {
            my ($expected, $bootstrap) = @args;
            die unless $expected eq $j->{target} || $expected eq $j->{previous};
            my ($repo, $sha, $hash) = coordinates(bytes($expected eq $j->{target} ? 'saved.md' : 'previous.md'));
            die unless $sha eq $expected && sha256_hex(bytes($bootstrap)) eq $hash;
            print "$repo\n";
        } elsif ($command eq 'publish' || $command eq 'rollback' || $command eq 'recover') {
            my $body = bytes($command eq 'publish' ? 'saved.md' : $command eq 'recover' ? 'recovery.md' : 'previous.md');
            chdir $anchor or die;
            my $current = sha256_hex(bytes('INSTALL-WITH-CLAUDE.md'));
            die unless grep { $current eq $j->{$_} } qw(previous.md recovery.md saved.md);
            atomic('INSTALL-WITH-CLAUDE.md', $body);
        } elsif ($command eq 'clear') {
            chdir $anchor or die;
            unlink 'update.pending-pin' or die;
            chdir $folder or die;
            # Only our fixed files; refuse links/hard links even during cleanup.
            for my $file (qw(guide.md bootstrap.sh saved.md previous.md recovery.md)) {
                safe($file); unlink $file or die;
            }
            chdir $anchor or die; rmdir $j->{dir} or die;
        } else { die; }
    }
    1;
};
exit($ok ? 0 : 2);
