# System-Perl data and removal operations. No buyer text is emitted.
use strict;
use feature qw(fc);
use Unicode::Normalize qw(NFD);
use warnings;
use JSON::PP;
use Fcntl qw(:DEFAULT :flock);
use File::Temp qw(tempfile);
use POSIX qw(strftime);
use Cwd qw(abs_path);
use File::Basename qw(dirname basename);
use Digest::SHA qw(sha256_hex);
use Encode qw(decode encode);
umask 0077;
my $json = JSON::PP->new->utf8->canonical;
sub bytes {
    my ($file, $limit, $expected) = @_; $limit //= 2097152;
    sysopen(my $in, $file, O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or die;
    my @s = stat $in; die unless -f _ && $s[4] == $< && $s[7] <= $limit;
    die if $expected && !same(\@s,$expected);
    local $/; my $text = <$in>; close $in or die; return $text // '';
}
sub data { return $json->decode(bytes($_[0])); }
sub atomic {
    my ($file, $value) = @_;
    my ($out, $tmp) = tempfile('.ops.XXXXXX', DIR => dirname($file), UNLINK => 1);
    chmod 0600, $tmp or die;
    print $out $json->encode($value) or die; close $out or die;
    rename $tmp, $file or die;
}
sub owned {
    my ($file, $kind) = @_; my @s = lstat $file;
    return @s && !-l _ && $s[4] == $< && ($kind eq 'dir' ? -d _ : -f _);
}
sub safe_path {
    my ($file, $parent, $kind) = @_;
    return 0 unless $file =~ m{\A/} && $parent =~ m{\A/} && $parent ne '/' &&
        index($file, "$parent/") == 0 && $file !~ m{(?:\A|/)\.\.?(?:/|\z)|[\x00-\x1f\x7f]|//|/\z};
    my $current = $parent;
    return 0 unless owned($current, 'dir');
    my @parts = split '/', substr($file, length($parent) + 1);
    for my $i (0..$#parts) {
        $current .= "/$parts[$i]";
        return 0 unless owned($current, $i == $#parts ? $kind : 'dir');
    }
    return 1;
}
sub same {
    my ($a,$b) = @_; return @$a && @$b && $a->[0] == $b->[0] && $a->[1] == $b->[1];
}
# chdir(FILEHANDLE) uses fchdir: no pathname is resolved after the open.
sub enter {
    my ($name, $expected) = @_;
    my @before = lstat $name;
    die unless @before && !-l _ && -d _ && $before[4] == $<;
    die if $expected && !same(\@before,$expected);
    sysopen(my $fd,$name,O_RDONLY|O_NOFOLLOW|O_DIRECTORY) or die;
    my @opened = stat $fd; die unless same(\@before,\@opened);
    chdir $fd or die;
    my @here = lstat '.'; die unless same(\@opened,\@here);
    return ($fd,\@opened);
}
sub at_parent {
    my ($file,$home,$expected,$action) = @_;
    die unless $file =~ m{\A/} && index($file,"$home/") == 0 &&
        $file !~ m{(?:\A|/)\.\.?(?:/|\z)|[\x00-\x1f\x7f]|//|/\z};
    my ($anchor,$hs) = enter($home, $expected ? $expected->[0] : undef);
    my @chain = ($hs); my @handles = ($anchor);
    my @parts = split '/',substr($file,length($home)+1);
    my $leaf = pop @parts;
    my $ok = eval {
        for my $part (@parts) {
            my ($fd,$st) = enter($part,$expected ? $expected->[scalar @chain] : undef);
            push @handles,$fd; push @chain,$st;
        }
        $action->($leaf,\@chain);
        1;
    };
    chdir $anchor or die;
    die unless $ok;
}
sub eligible {
    my ($file,$home,$kind,$predicate) = @_;
    my $item;
    eval { at_parent($file,$home,undef,sub {
        my ($leaf,$chain) = @_;
        die unless owned($leaf,$kind);
        my @st = lstat $leaf;
        if ($kind eq 'dir') {
            my ($fd) = enter($leaf,\@st);
            die if $predicate && !$predicate->('.');
        } else { die if $predicate && !$predicate->($leaf,\@st); }
        $item = {file=>$file,home=>$home,kind=>$kind,chain=>$chain,stat=>\@st,predicate=>$predicate};
    }); }; return $@ ? undef : $item;
}
sub writable {
    my @s=stat '.'; die unless @s && $s[4]==$<;
    chmod($s[2] | 0200,'.') or die unless $s[2] & 0200;
}
# Failure injection is only available to isolated test installations.
sub denied_test {
    my ($path,$kind)=@_;
    return ($ENV{CAMPAIGN_BOARD_TEST}//'') eq '1' &&
        ($ENV{CAMPAIGN_BOARD_OPS_DENY}//'') eq $path &&
        ($ENV{CAMPAIGN_BOARD_OPS_DENY_KIND}//'') eq $kind;
}
sub empty_directory {
    my ($item,$path,$device)=@_;
    writable();
    opendir my $dir,'.' or die;
    my %last=('.campaign-board-lock.sha256'=>1);
    my @names=sort { ($last{$a}//0)<=>($last{$b}//0) || $a cmp $b }
        grep {$_ ne '.' && $_ ne '..'} readdir $dir;
    my $ok=1;
    for my $name (@names) {
        next if !$ok && $last{$name};
        my $child="$path/$name";
        my $removed=eval {
            my @st=lstat $name; die unless @st;
            die if $st[0] != $device || denied_test($child,'device') || denied_test($child,'unlink');
            die if $st[4] != $< || denied_test($child,'owner');
            if (-d _ && !-l _) {
                my ($fd)=enter($name,\@st);
                my $empty=empty_directory($item,$child,$device);
                chdir $dir or die;
                die unless $empty;
                my @now=lstat $name; die unless same(\@st,\@now) && !-l _;
                die if denied_test($child,'rmdir');
                rmdir $name or die;
            } else {
                my @now=lstat $name; die unless same(\@st,\@now);
                unlink $name or die;
                pause_test('state-lock-unlinked') if $name eq 'maintenance.lock';
            }
            1;
        };
        # A refused child must not abort cleanup of its siblings, or leave cwd
        # inside that child. The still-open directory is the only way back.
        chdir $dir or die;
        $ok=0 unless $removed;
    }
    closedir $dir or die;
    return $ok;
}
sub remove_item {
    my ($item)=@_; return 0 unless $item;
    return eval {
        at_parent($item->{file},$item->{home},$item->{chain},sub {
            my ($leaf)=@_; my @st=lstat $leaf;
            die unless same(\@st,$item->{stat}) && owned($leaf,$item->{kind});
            opendir my $parent,'.' or die;
            my @parent=stat $parent;
            # Never change a directory outside the removal target.
            die unless ($parent[2] & 0200) && -w '.';
            if ($item->{kind} eq 'dir') {
                my ($fd)=enter($leaf,$item->{stat});
                die if $item->{predicate} && !$item->{predicate}->('.');
                my $empty=empty_directory($item,$item->{file},$st[0]);
                chdir $parent or die;
                die unless $empty;
            } else { die if $item->{predicate} && !$item->{predicate}->($leaf,$item->{stat}); }
            my @now=lstat $leaf; die unless same(\@now,$item->{stat}) && !-l _;
            die if denied_test($item->{file},'rmdir');
            if ($item->{kind} eq 'dir') { rmdir $leaf or die; } else { unlink $leaf or die; }
        }); 1;
    } ? 1 : 0;
}
sub normalized {
    my ($path)=@_;
    $path=decode('UTF-8',$path,1) unless utf8::is_utf8($path);
    $path =~ s/\A[\s\x{FEFF}]+|[\s\x{FEFF}]+\z//g;
    $path=NFD(fc(NFD($path)));
    my @parts;
    for my $part (split '/', $path) {
        next if $part eq '' || $part eq '.';
        if ($part eq '..') { pop @parts; } else { push @parts,$part; }
    }
    return '/'.join('/',@parts);
}
sub lexical_overlap {
    my ($x,$y)=map {normalized($_)} @_;
    return $x eq $y || index($x,"$y/")==0 || index($y,"$x/")==0 || $x eq '/' || $y eq '/';
}
# Resolve the nearest existing ancestor before walking physical parents. This
# handles aliases and missing descendants on case/normalization-insensitive disks.
sub ancestor_ids {
    my ($path)=@_;
    while (!-e $path) {
        die if -l $path; # A dangling alias has no safe physical interpretation.
        my $parent=dirname($path); die if $parent eq $path;
        $path=$parent;
    }
    $path=abs_path($path); die unless defined $path;
    my %ids;
    while (1) {
        my @st=stat $path; die unless @st;
        $ids{"$st[0]:$st[1]"}=1;
        last if $path eq '/';
        $path=dirname($path);
    }
    return \%ids;
}
sub overlaps {
    my ($target,$protected)=@_;
    return 1 if lexical_overlap($target,$protected);
    my @target=stat $target; die unless @target;
    my $parents=ancestor_ids($protected);
    return 1 if $parents->{"$target[0]:$target[1]"};
    my @protected=stat $protected;
    return @protected && ancestor_ids($target)->{"$protected[0]:$protected[1]"};
}
sub environment_text {
    my ($text,$allow_expansion)=@_;
    $text=decode('UTF-8',$text,1) unless utf8::is_utf8($text);
    # Validate the whole input, including comments and unrelated assignments.
    # Only space, TAB, LF and CR are supported whitespace. File expansion syntax
    # is checked per line after parsing identifies comments outside all matches.
    die if $text =~ /(?![ \t\r\n])[\p{Cc}\p{White_Space}\x{FEFF}]/;
    die if !$allow_expansion && $text =~ /[\$\\]/;
    return $text;
}
sub path_tokens {
    my ($text,$comment)=@_; my @paths;
    for my $token (split /[ \t\r\n"'`=:#,;]+/, $text) {
        next unless $token =~ m{\A[/~]};
        if ($token =~ /\A~/) { next if $comment; die; }
        push @paths,encode('UTF-8',$token);
        $token =~ s{/+\z}{};
        push @paths,encode('UTF-8',$token) if length $token;
    }
    return @paths;
}
sub storage_path {
    my ($key,$value)=@_;
    die if $value =~ /\p{Cc}|\A[ \t\r\n]|[ \t\r\n]\z/;
    return () if $value eq '';
    die unless $value =~ m{\A/};
    $value=encode('UTF-8',$value);
    return $key eq 'CAMPAIGN_COUNCIL_CLIENT_PROFILE' ? dirname($value) : $value;
}
sub protected_paths {
    my ($root)=@_;
    die if ($ENV{NODE_ENV}//'') eq 'test';
    my @paths=($root);
    my @keys=qw(CAMPAIGN_COUNCIL_DATA_DIR CAMPAIGN_COUNCIL_CLIENT_PROFILE
        RUNS_DIR_OVERRIDE RUNS_LEGACY_DIR_OVERRIDE LANDING_PAGES_DIR
        CAMPAIGN_COUNCIL_CHROME_PROFILE_DIR CAMPAIGN_COUNCIL_MOCKUP_CACHE_DIR);
    my $keys=join('|',@keys); $keys=qr/(?:$keys)/;
    for my $key (@keys) {
        next unless exists $ENV{$key};
        my $value=environment_text($ENV{$key});
        push @paths,storage_path($key,$value),path_tokens($value);
    }
    # Next development precedence. Validate even shadowed values, and retain
    # their paths conservatively because they may already contain business data.
    for my $file (qw(.env.development.local .env.local .env.development .env)) {
        next unless -e "$root/$file" || -l "$root/$file";
        my $environment=environment_text(bytes("$root/$file"),1);
        $environment =~ s/\r\n?/\n/g;
        # Unicode assignment names are outside the mirrored ASCII grammar.
        while ($environment =~ /^[ \t]*(?:export[ \t]+)?([\p{L}\p{N}_.-]+)[ \t]*[=:]/mg) {
            die if $1 =~ /[^\x00-\x7f]/;
        }
        my $unparsed=$environment;
        my @matches;
        # Mirror @next/env on the original text with ASCII keys and explicit
        # supported whitespace. Never remove comment-looking quoted lines first.
        while ($environment =~ /(?:^|^)[ \t\n]*(?:export[ \t\n]+)?([A-Za-z0-9_.-]+)(?:[ \t\n]*=[ \t\n]*?|:[ \t\n]+?)([ \t\n]*'(?:\\'|[^'])*'|[ \t\n]*"(?:\\"|[^"])*"|[ \t\n]*`(?:\\`|[^`])*`|[^#\r\n]+)?[ \t\n]*(?:#.*)?(?:$|$)/mg) {
            push @matches,[$1,$2//'',$-[0],$+[0]];
        }
        # Only whole-line comments outside EVERY assignment span are exempt
        # from expansion refusal. Quoted values may contain comment-looking lines.
        while ($environment =~ /[^\n]+/g) {
            my ($line,$start,$end)=($&,$-[0],$+[0]);
            my $comment=$line =~ /\A[ \t]*#/ &&
                !grep {$_->[2]<$end && $_->[3]>$start} @matches;
            environment_text($line,$comment);
            # Keep absolute path tokens even in exempt comments.
            push @paths,path_tokens($line,$comment);
        }
        for my $match (@matches) {
            my ($key,$value,$start,$end)=@$match;
            next unless $key =~ /\A$keys\z/;
            substr($unparsed,$start,$end-$start)=' ' x ($end-$start);
            # Spaces after the assignment operator are dotenv syntax. Unicode
            # whitespace and spaces within quotes are part of the raw value.
            $value =~ s/\A[ \t]+//;
            if ($value =~ /\A(['"`])/) {
                my $quote=$1;
                die unless $value =~ /\A\Q$quote\E(.*)\Q$quote\E\z/s;
                $value=$1;
            }
            push @paths,storage_path($key,$value);
        }
        $unparsed =~ s/^[ \t]*\#.*$//mg;
        die if $unparsed =~ /$keys/;
    }
    # Validate physical ancestry before any removal, including missing paths.
    ancestor_ids($_) for @paths;
    my %seen; return grep {!$seen{$_}++} @paths;
}
# Only remove the state directory itself when it is empty. Never walk its
# unknown entries and never make its parent writable.
sub remove_empty_state {
    my ($item)=@_;
    return eval {
        at_parent($item->{file},$item->{home},$item->{chain},sub {
            my ($leaf)=@_; my @now=lstat $leaf;
            die unless same(\@now,$item->{stat}) && owned($leaf,'dir');
            die if denied_test($item->{file},'rmdir');
            rmdir $leaf or die;
        }); 1;
    } ? 1 : 0;
}
sub pause_test {
    my ($point)=@_;
    return unless ($ENV{CAMPAIGN_BOARD_TEST}//'') eq '1' && ($ENV{CAMPAIGN_BOARD_OPS_POINT}//'') eq $point;
    my $hook=$ENV{CAMPAIGN_BOARD_OPS_PAUSE}; return unless defined $hook;
    open my $ready,'>',"$hook.ready" or die; close $ready;
    my $until=time+20;
    while (!-f "$hook.resume") { die if time>$until; select undef,undef,undef,0.02; }
}
sub server_snapshot {
    my ($file) = @_;
    sysopen(my $in,$file,O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or die;
    my @s=stat $in; die unless -f _ && $s[4]==$< && $s[7]<=16384;
    my $text=''; my $n=read($in,$text,16385); die unless defined($n) && $n<=16384;
    close $in or die;
    my @now=lstat $file; die unless @now && !-l _ && $s[0]==$now[0] && $s[1]==$now[1];
    return ($text, sha256_hex(join(':', @s[0,1,7,9,10]) . ':' . $text));
}
sub server {
    my ($text) = @_; my $s = $json->decode($text);
    die unless ref($s) eq 'HASH' && ($s->{pid}//'') =~ /\A[1-9][0-9]{0,8}\z/ && $s->{pid} > 1 &&
        ($s->{started}//'') =~ /\A[^\x00-\x1f\x7f]{1,160}\z/ && $s->{started} ne 'unavailable' &&
        ($s->{port}//'') =~ /\A[0-9]{4,5}\z/ && $s->{port} >= 1024 && $s->{port} <= 65535 &&
        ($s->{boardRoot}//'') =~ m{\A/[^\x00-\x1f\x7f]+\z};
    return $s;
}
sub notice {
    my ($catalog, $key, $item) = @_;
    my $text = $catalog->{$key}; die unless defined $text && !ref $text;
    $text =~ s/\{item\}/$item/g if defined $item;
    print encode('UTF-8', $text), "\n";
}
sub job {
    my $pid=fork(); die unless defined $pid;
    if (!$pid) {
        open STDOUT,'>','/dev/null' or POSIX::_exit(2);
        open STDERR,'>','/dev/null' or POSIX::_exit(2);
        alarm 10; exec @_ or POSIX::_exit(2);
    }
    waitpid($pid,0); return $?;
}
sub capture {
    pipe(my $reader,my $writer) or die;
    my $pid=fork(); die unless defined $pid;
    if (!$pid) {
        close $reader; open STDOUT,'>&',$writer or POSIX::_exit(2);
        open STDERR,'>','/dev/null' or POSIX::_exit(2);
        alarm 10; exec @_ or POSIX::_exit(2);
    }
    close $writer; my $text='';
    while (length($text)<=2097152) { my $n=read($reader,my $buf,4096); last unless $n; $text.=$buf; }
    close $reader; waitpid($pid,0); return '' if $? || length($text)>2097152;
    $text =~ s/\s+\z//; return $text;
}
sub main {
    my ($cmd, @args) = @ARGV;
    if ($cmd eq 'port-free') {
        require IO::Socket::INET;
        my $port=$args[0]; die unless $port =~ /\A[0-9]{4,5}\z/ && $port<=65535;
        # Connect probe only: macOS refuses a bind while a closed connection on the
        # port is in TIME_WAIT, even with SO_REUSEADDR, which is not a live server.
        # Refused means free; an answer means busy; anything else is unknown.
        # Blocking connect (no Timeout): with Timeout, IO::Socket::INET returns an
        # unconnected socket object even when the loopback connect was refused.
        local $SIG{ALRM}=sub { exit 2; };
        alarm 5;
        my $connection=IO::Socket::INET->new(PeerAddr=>'127.0.0.1',PeerPort=>$port,Proto=>'tcp');
        my $refused=$!{ECONNREFUSED};
        alarm 0;
        exit 1 if $connection && defined $connection->peerport;
        exit($refused?0:2);
    }
    if ($cmd eq 'support-reduced') {
        my ($state,$home,$sysctl,$sw,$df)=@args;
        die unless owned($state,'dir');
        my @lines=('format=1');
        my $put=sub { my ($key,$value,$pattern)=@_; push @lines,"$key=".(defined($value) && $value =~ $pattern?$value:'unknown'); };
        $put->('macos',capture($sw,'-productVersion'),qr/\A[0-9]+(?:\.[0-9]+){1,3}\z/);
        my $arm=capture($sysctl,'-n','hw.optional.arm64');
        $put->('chip',$arm eq '1'?'arm64':capture($sysctl,'-n','hw.machine'),qr/\A(?:arm64|x86_64)\z/);
        my $ram=capture($sysctl,'-n','hw.memsize');
        $put->('ram_gb',$ram =~ /\A[0-9]{1,16}\z/?int($ram/1073741824):'',qr/\A[0-9]{1,8}\z/);
        my @df=split /\n/,capture($df,'-Pk',$home); my @cols=split /\s+/,($df[1]//'');
        $put->('disk_free_gb',($cols[3]//'') =~ /\A[0-9]{1,16}\z/?int($cols[3]*1024/1000000000):'',qr/\A[0-9]{1,8}\z/);
        my $count=0;
        for my $file (glob_quoted("$state/phases",qr/\A[a-z0-9][a-z0-9-]{0,39}\.json\z/)) {
            last if $count++>=2000; my $id=basename($file); $id =~ s/\.json\z//;
            my $phase=eval {data($file)}; $phase={} unless ref($phase) eq 'HASH';
            $put->("phase.$id.status",$phase->{status},qr/\A(?:start|ok|skip|need-user|fail|running|lost)\z/);
            my $last=$phase->{last}//'';
            my $code=$last =~ /\A\@\@board step=\Q$id\E status=(?:start|ok|skip|need-user|fail|running|lost) code=([A-Z][A-Z0-9_]{0,39})(?: attempt=[a-f0-9]{32})?\z/?$1:'';
            $put->("phase.$id.code",$code,qr/\A[A-Z][A-Z0-9_]{0,39}\z/);
        }
        my $folder="$state/support";
        mkdir $folder,0700 unless -e $folder; die unless owned($folder,'dir'); chmod 0700,$folder or die;
        my $name='board-support-'.strftime('%Y%m%d-%H%M%S',gmtime).'.txt';
        my ($out,$tmp)=tempfile('.support.XXXXXX',DIR=>$folder,UNLINK=>1);
        chmod 0600,$tmp or die; print $out join("\n",@lines)."\n" or die;
        close $out or die; rename $tmp,"$folder/$name" or die;
        print "$name\n"; return;
    }
    if ($cmd eq 'safe-state') { exit((defined($args[1]) ? safe_path($args[0],$args[1],'dir') : owned($args[0], 'dir')) ? 0 : 2); }
    if ($cmd eq 'server-read') {
        my $file = $args[0]; exit 1 unless -e $file || -l $file;
        my ($text, $digest) = server_snapshot($file); my $s = server($text);
        print encode("UTF-8",join("\n", $digest, $s->{pid}, $s->{started}, $s->{port}, $s->{boardRoot})), "\n"; return;
    }
    if ($cmd eq 'server-write') {
        my ($file, $pid, $started, $port, $root) = @args;
        atomic($file, {pid => 0+$pid, started => $started, port => 0+$port, boardRoot => decode('UTF-8',$root,1)}); return;
    }
    if ($cmd eq 'server-remove') {
        my ($file, $digest) = @args; return unless -e $file;
        my (undef, $current) = server_snapshot($file); return unless $current eq $digest;
        unlink $file or die; return;
    }
    if ($cmd eq 'browser-record') {
        my ($state, $home) = @args;
        my $file = "$state/browser-cache.json", my $parent = "$home/Library/Caches/ms-playwright";
        my $old = eval { data($file) } // []; die unless ref($old) eq 'ARRAY';
        my %records;
        for my $entry (@$old) {
            next unless ref($entry) eq 'HASH' && ($entry->{name}//'') =~ /\A(?:chromium|chromium_headless_shell|ffmpeg)-[0-9]+\z/ && JSON::PP::is_bool($entry->{preexisting});
            $records{$entry->{name}} = $entry;
        }
        while (<STDIN>) {
            chomp; next unless /^\s*Install location:\s*(.+?)\s*$/;
            my $location = $1; next unless dirname($location) eq $parent;
            my $name = basename($location); next unless $name =~ /\A(?:chromium|chromium_headless_shell|ffmpeg)-[0-9]+\z/;
            $records{$name} //= {name => $name, preexisting => (-e $location || -l $location) ? JSON::PP::true : JSON::PP::false};
        }
        atomic($file, [map { $records{$_} } sort keys %records]); return;
    }
    if ($cmd eq 'launcher-record') {
        my ($state,$file,$id)=@args; die unless $id =~ /\A(?:desktop|home)\z/;
        my %hashes;
        my $old=eval { bytes("$state/launchers.sha256",4096) } // '';
        while ($old =~ /^([a-f0-9]{64})  (desktop|home)$/mg) { $hashes{$2}=$1; }
        $hashes{$id}=sha256_hex(bytes($file));
        my ($out,$tmp)=tempfile('.launchers.XXXXXX',DIR=>$state,UNLINK=>1);
        print $out join('',map { "$hashes{$_}  $_\n" } sort keys %hashes) or die;
        close $out or die; rename $tmp,"$state/launchers.sha256" or die; return;
    }
    if ($cmd eq 'uninstall') {
        my ($state, $home, $root, $yes, $launchctl) = @args;
        if (($ENV{CAMPAIGN_BOARD_TEST}//'') ne '1') {
            my $account_home=(getpwuid($<))[7];
            exit 4 unless defined($account_home) && $home eq $account_home && $state eq "$account_home/.campaign-board";
        }
        my $runtime=dirname(dirname(dirname(abs_path(__FILE__))));
        my @protected=eval {protected_paths($root)}; exit 4 if $@;
        exit 3 unless -e $state || -l $state;
        exit 4 unless safe_path($state,$home,'dir');
        # The shell holds the account-home and maintenance gates. Direct helper
        # callers acquire the same gates before observing or deleting anything.
        sysopen(my $home_gate,$home,O_RDONLY|O_NOFOLLOW|O_DIRECTORY) or die;
        my @locks;
        if (($ENV{CB_OPS_GATE}//'') eq 'held') {
            open(my $inherited,'<&=',5) or die;
            my @fd=stat $inherited; my @home_stat=stat $home_gate;
            die unless same(\@fd,\@home_stat) && flock($inherited,LOCK_EX|LOCK_NB);
            push @locks,$inherited;
        } else {
            flock($home_gate,LOCK_EX|LOCK_NB) or exit 5;
            if (-e "$state/maintenance.lock" || $yes eq 'yes') {
                sysopen(my $gate,"$state/maintenance.lock",O_RDWR|O_NOFOLLOW|($yes eq 'yes'?O_CREAT:0),0600) or die;
                flock($gate,LOCK_EX|LOCK_NB) or exit 5; push @locks,$gate;
            }
        }
        my $catalog = data("$runtime/install/messages-he.json");
        my $name = encode('UTF-8', $catalog->{'launcher.name'}); die if $name =~ m{/|[\x00-\x1f\x7f]};
        my $template = bytes("$runtime/install/mac/launcher.template.sh");
        my $browsers = eval { data("$state/browser-cache.json") } // [];
        my %hashes;
        my $record=eval { bytes("$state/launchers.sha256",4096) } // '';
        while ($record =~ /^([a-f0-9]{64})  (desktop|home)$/mg) { $hashes{$2}=$1; }
        if ($yes ne 'yes' && (-e "$state/server.lock" || -l "$state/server.lock")) {
            sysopen(my $lock, "$state/server.lock", O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or die;
            die unless -f $lock;
            flock($lock,LOCK_EX|LOCK_NB) or exit 5; push @locks,$lock;
        }
        for my $file (glob_quoted("$state/phases", qr/\A[a-z0-9][a-z0-9-]{0,39}\.lock\z/)) {
            sysopen(my $lock, $file, O_RDONLY|O_NOFOLLOW|O_NONBLOCK) or die;
            die unless -f $lock;
            flock($lock,LOCK_EX|LOCK_NB) or exit 5; push @locks,$lock;
        }
        my @items;
        my $add=sub {
            my ($id,$group,$file,$kind,$predicate,$wanted)=@_;
            return unless -e $file || -l $file;
            my $object=eligible($file,$home,$kind,$predicate);
            push @items,{id=>$id,group=>$group,wanted=>$wanted,object=>$object,file=>$file,eligible=>!!$object};
        };
        my @jobs;
        for my $plist (glob_quoted("$state/launchd",qr/\.plist\z/)) {
            next unless safe_path($plist,$state,'file');
            # plutil is read only; capture its output, never forward diagnostics.
            my $label=capture('/usr/bin/plutil','-extract','Label','raw','-o','-',$plist);
            next unless $label =~ /\Ail\.campaign-board\.[A-Za-z0-9.-]{1,160}\z/;
            push @jobs,$label if job($launchctl,'list',$label)==0;
        }
        for my $where ('desktop','home') {
            my $file=$where eq 'desktop'?"$home/Desktop/$name":"$home/$name";
            $add->("launcher-$where",'launchers',$file,'file',sub {
                my $body=bytes($_[0],undef,$_[1]);
                return sha256_hex($body) eq $hashes{$where} if defined($hashes{$where});
                my $at=index($body,"# Values above are generated using Bash printf %q. This body is fixed.\n");
                return $at>=0 && substr($body,$at) eq $template;
            },0);
        }
        $add->('venv','venv',"$home/.campaign-council-venv",'dir',sub {
            return bytes("$_[0]/.campaign-board-lock.sha256",1024) =~ /\A[a-f0-9]{64} [0-9]+\.[0-9]+\.[0-9]+\n?\z/;
        },0);
        if (ref($browsers) eq 'ARRAY') {
            for my $entry (@$browsers) {
                next unless ref($entry) eq 'HASH' && ($entry->{name}//'') =~ /\A(?:chromium|chromium_headless_shell|ffmpeg)-[0-9]+\z/;
                my $created=JSON::PP::is_bool($entry->{preexisting}) && !$entry->{preexisting};
                $add->('browser','browsers',"$home/Library/Caches/ms-playwright/$entry->{name}",'dir',sub {$created},0);
            }
        }
        my $failed=0;
        my $state_item=eligible($state,$home,'dir',undef); exit 4 unless $state_item;
        # Fixed names from steps/{clt,python,browser}, lib/{tools,inspection,
        # protocol,install-state,mac-steps,server,support}, mac/{bootstrap,claude,
        # finish,worker}, and the answer receiver. Only exact temporary patterns
        # are eligible, with regular-file, owner and single-link checks repeated
        # at removal. Unknown names belong to the buyer. Ownership records and
        # the saved verification files go last so partial runs can be retried.
        for my $file (glob_quoted($state,qr/\A\.(?:download|clt|env|login|doctor|launcher|launchers|marker|install-state|ops|pin)\.[A-Za-z0-9_]{6}\z/)) {
            $add->('temporary','state',$file,'file',sub {$_[1][3] == 1},1);
        }
        for my $file (glob_quoted($state,qr/\A(?:\.inspection\.[A-Za-z0-9_]{6}|\.update-pin\.[A-Za-z0-9]{8})\z/)) {
            $add->('inspection','state',$file,'dir',undef,1);
        }
        for my $name (qw(tools cache logs phases launchd support ca inbox env
            answers.json clt-requested login.command launcher.path check-mac.sh
            env.lock install-state.lock server.json server.lock starting.lock update-start.lock
            maintenance.lock install-state.json update.pending-pin INSTALL-WITH-CLAUDE.md checkout-verified
            browser-cache.json launchers.sha256)) {
            my $file="$state/$name";
            my $kind=(-d $file && !-l $file)?'dir':'file';
            $add->($name,'state',$file,$kind,undef,1);
        }
        for my $item (@items) {
            my $overlap=eval {scalar grep {overlaps($item->{file},$_)} @protected};
            if ($@ || $overlap || ($item->{group} eq 'state' && $item->{object} &&
                $item->{object}{stat}[0] != $state_item->{stat}[0])) {
                $item->{object}=undef; $item->{wanted}=1;
            }
        }
        if ($yes ne 'yes') {
            notice($catalog,'uninstall.remove_jobs') if @jobs;
            my %messages=(launchers=>'uninstall.remove_launchers',venv=>'uninstall.remove_venv',browsers=>'uninstall.remove_browsers',state=>'uninstall.remove_state');
            for my $group (qw(launchers venv browsers state)) {
                notice($catalog,$messages{$group}) if grep {$_->{group} eq $group && $_->{object}} @items;
            }
            notice($catalog,$_) for qw(uninstall.keep_board uninstall.keep_data);
            return;
        }
        chdir $home or die;
        pause_test('validated');
        my $jobs_kept=0;
        for my $label (@jobs) {
            job($launchctl,'bootout',"gui/$</$label");
            if (job($launchctl,'list',$label)==0) { notice($catalog,'uninstall.kept','job'); $failed=1; $jobs_kept=1; }
        }
        my $state_started=0;
        for my $item (@items) {
            if ($item->{group} eq 'state' && !$state_started++) { pause_test('before-state'); }
            if ($jobs_kept && $item->{id} eq 'launchd') { notice($catalog,'uninstall.kept','launchd'); next; }
            # Keep ownership evidence and saved verification on a partial run;
            # a repeated request verifies the checkout again before retrying.
            next if $failed && $item->{id} =~ /\A(?:install-state\.json|INSTALL-WITH-CLAUDE\.md|checkout-verified|browser-cache\.json|launchers\.sha256)\z/;
            my $protected=eval {scalar grep {overlaps($item->{file},$_)} @protected};
            my $removed=!$@ && !$protected && remove_item($item->{object});
            pause_test('state-lock-unlinked') if $removed && $item->{id} eq 'maintenance.lock';
            if (!$removed) {
                notice($catalog,'uninstall.kept',$item->{id});
                $failed=1 if $item->{wanted} || $item->{eligible};
            }
        }
        my $state_protected=eval {scalar grep {overlaps($state,$_)} @protected};
        if ($failed || $@ || $state_protected || !remove_empty_state($state_item)) {
            notice($catalog,'uninstall.kept','state'); $failed=1;
        }
        exit 6 if $failed;
        return;
    }
    die;
}
sub glob_quoted {
    my ($dir,$pattern) = @_;
    return () unless owned($dir,'dir');
    opendir my $in,$dir or die;
    my @files = map { "$dir/$_" } grep { /$pattern/ } readdir $in;
    closedir $in; return sort @files;
}
eval { main(); }; exit($@ ? 2 : 0);
